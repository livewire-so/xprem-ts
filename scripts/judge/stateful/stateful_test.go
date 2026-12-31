// Stateful judge sequences (stage-1 remaining gate 2, sequences 1-2;
// sequence 3, unauthorized publish, runs over HTTP in scripts/judge/live.mjs).
//
// Each sequence drives the real services/repositories against a real
// Postgres and a real local bucket, injects a failure at the exact step
// whose atomicity is being judged, and compares DB rows and bucket objects
// before/after every step:
//
//  1. Channel rollout promotion failure rolls back: PromoteChannelRollout
//     repoints the channel and deletes the rollout row in one transaction.
//     A trigger makes the delete fail; no partial promotion may remain.
//     The per-update rollout finish (100%) is judged the same way across
//     both platform rows.
//  2. Transient publish failures keep the STAGED upload, keep the update
//     invisible through the real manifest-serving read
//     (GetLatestUpdateForClient over the cached rollout query), and a
//     retry publishes it. Two distinct failure points are judged:
//     AcceptUploads cannot copy the staged config into place, and the
//     service's verification-unavailable branch (blob promotion storage
//     failure after acceptance succeeded) must retain the upload folder
//     instead of deleting it.
//
// Isolation: the suite creates its own database exclusively through the
// admin URL (ownership token, dropped only with that token) and never
// touches a pre-existing TEST_DATABASE_URL database. Every direct SQL
// mutation is scoped to the fixture's composite keys, asserts its
// affected-row count, and restores state under defer even when an
// assertion fails midway. Fault triggers are scoped to the fixture's
// own rows, never database-wide.
//
// Negative controls are part of each test: a deliberately corrupted state
// (simulated partial promotion, a visibility expectation inverted) must be
// detected by the same comparison helpers that assert the real invariants,
// proving the judge can go red.
//
// Requires JUDGE_PG_ADMIN_URL (a Postgres maintenance database the suite
// may create/drop its owned database in). In CI an unset variable is a
// failure, never a skip.
package stateful_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"xprem/internal/bucket"
	"xprem/internal/cache"
	"xprem/internal/database/postgres"
	"xprem/internal/repository"
	"xprem/internal/services"
	"xprem/internal/types"
	"xprem/internal/update"
	"xprem/scripts/judge/livekit"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The suite-owned database: created exclusively in TestMain, dropped
// only with its ownership token after the run.
var (
	ownedDBName  string
	ownedDBURL   string
	ownedDBToken string
	ownedDBErr   error
)

func TestMain(m *testing.M) {
	adminURL := os.Getenv("JUDGE_PG_ADMIN_URL")
	if adminURL == "" {
		// Tests report the missing configuration themselves (fatal in
		// CI, skip locally); nothing to create or drop.
		os.Exit(m.Run())
	}
	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		log.Fatalf("stateful judge: mint database suffix: %v", err)
	}
	ownedDBName = fmt.Sprintf("judge_stateful_%d_%s", os.Getpid(), hex.EncodeToString(suffix))
	ctx := context.Background()
	ownedDBToken, ownedDBErr = livekit.CreateOwnedDatabase(ctx, adminURL, ownedDBName)
	if ownedDBErr == nil {
		ownedDBURL, ownedDBErr = livekit.DatabaseURLFor(adminURL, ownedDBName)
	}
	if ownedDBErr == nil {
		os.Setenv("ADMIN_EMAIL", "judge-admin@example.com")
		os.Setenv("ADMIN_PASSWORD", "Judge-Admin-Password-1!")
		os.Setenv("DB_KEYS_MASTER_KEY_B64", "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=")
		postgres.RunDBMigrations(ownedDBURL)
	}
	code := m.Run()
	if ownedDBToken != "" {
		if err := livekit.DropOwnedDatabase(ctx, adminURL, ownedDBName, ownedDBToken); err != nil {
			log.Printf("stateful judge: drop owned database %s failed: %v", ownedDBName, err)
			if code == 0 {
				code = 1
			}
		}
	}
	os.Exit(code)
}

type fixture struct {
	pool      *pgxpool.Pool
	appID     string
	bucketDir string
	// Update ids are epoch-millis shaped and the derived update UUID is
	// globally unique, so ids must differ across fixtures sharing the
	// suite database; a wall-clock base (as real publishes use) does that.
	idBase   int64
	apps     *repository.PostgresAppRepository
	branches *repository.PostgresBranchRepository
	channels *repository.PostgresChannelRepository
	updates  *repository.PostgresUpdateRepository
	rollouts *repository.PostgresRolloutRepository
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	if os.Getenv("TEST_DATABASE_URL") != "" && os.Getenv("JUDGE_PG_ADMIN_URL") == "" {
		t.Fatal("TEST_DATABASE_URL is no longer accepted: the stateful judge " +
			"creates its own owned database from JUDGE_PG_ADMIN_URL and never " +
			"mutates a pre-existing database")
	}
	if ownedDBErr != nil {
		t.Fatalf("create owned stateful database: %v", ownedDBErr)
	}
	if ownedDBURL == "" {
		if os.Getenv("JUDGE_REQUIRE_STATEFUL") == "1" {
			t.Fatal("JUDGE_PG_ADMIN_URL must be set when JUDGE_REQUIRE_STATEFUL=1: the stateful judge sequences must run, not skip")
		}
		t.Skip("JUDGE_PG_ADMIN_URL not set; start a Postgres and set it to run the stateful judge sequences")
	}
	t.Setenv("ADMIN_EMAIL", "judge-admin@example.com")
	t.Setenv("ADMIN_PASSWORD", "Judge-Admin-Password-1!")
	t.Setenv("DB_KEYS_MASTER_KEY_B64", "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=")

	pool, err := livekit.OpenPool(context.Background(), ownedDBURL)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	// Identity before mutation: the pool must be connected to the owned
	// database, not a redirected target.
	require.NoError(t, livekit.VerifyConnectedDatabase(
		context.Background(), pool, ownedDBName))
	engine := livekit.Engine(pool)

	bucketDir := t.TempDir()
	t.Setenv("STORAGE_MODE", "local")
	t.Setenv("LOCAL_BUCKET_BASE_PATH", bucketDir)
	t.Setenv("BASE_URL", "http://judge.invalid:3000")
	t.Setenv("JWT_SECRET", "judge-jwt-secret-test-only")
	bucket.ResetBucketInstance()
	t.Cleanup(bucket.ResetBucketInstance)
	require.NoError(t, cache.GetCache().Clear())

	f := &fixture{
		pool:      pool,
		appID:     uuid.NewString(),
		bucketDir: bucketDir,
		idBase:    time.Now().UnixMilli() * 100,
		apps:      repository.NewPostgresAppRepository(engine),
		branches:  repository.NewPostgresBranchRepository(engine),
		channels:  repository.NewPostgresChannelRepository(engine),
		updates:   repository.NewPostgresUpdateRepository(engine),
		rollouts:  repository.NewPostgresRolloutRepository(engine),
	}
	tag, err := pool.Exec(context.Background(),
		`INSERT INTO apps (id, name) VALUES ($1, 'judge-stateful')`, f.appID)
	require.NoError(t, err)
	require.EqualValues(t, 1, tag.RowsAffected())
	return f
}

// branchID resolves one of this fixture's branches by name.
func (f *fixture) branchID(t *testing.T, name string) int64 {
	t.Helper()
	var id int64
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT id FROM branches WHERE app_id=$1 AND name=$2`, f.appID, name).Scan(&id))
	return id
}

// execScoped runs one direct SQL mutation and asserts it touched exactly
// want rows: a mutation scoped by composite key must never silently hit
// zero rows (no-op control) or several (cross-branch corruption).
func (f *fixture) execScoped(t *testing.T, want int64, sql string, args ...any) {
	t.Helper()
	tag, err := f.pool.Exec(context.Background(), sql, args...)
	require.NoError(t, err, sql)
	require.EqualValues(t, want, tag.RowsAffected(),
		"scoped mutation must affect exactly %d row(s): %s", want, sql)
}

// appRows snapshots the publish-state rows belonging to this fixture's app
// in canonical JSON form, for exact before/after comparison. Numbers are
// decoded with UseNumber so >2^53 ids and arbitrary-precision decimals
// keep their exact text instead of rounding through float64.
func (f *fixture) appRows(t *testing.T) map[string]string {
	t.Helper()
	ctx := context.Background()
	queries := map[string]string{
		"branches": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT * FROM branches WHERE app_id=$1) x`,
		"channels": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT * FROM channels WHERE app_id=$1) x`,
		"channel_rollouts": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT r.* FROM channel_rollouts r JOIN channels c ON c.id=r.channel_id
				WHERE c.app_id=$1) x`,
		"updates": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT u.* FROM updates u JOIN branches b ON b.id=u.branch_id
				WHERE b.app_id=$1) x`,
		"blobs": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT * FROM blobs WHERE app_id=$1) x`,
		"runtime_versions": `SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')
			FROM (SELECT * FROM runtime_versions WHERE app_id=$1) x`,
	}
	out := map[string]string{}
	for table, query := range queries {
		var raw []byte
		require.NoError(t, f.pool.QueryRow(ctx, query, f.appID).Scan(&raw), table)
		var normalized any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		require.NoError(t, decoder.Decode(&normalized), table)
		canonical, err := json.Marshal(normalized)
		require.NoError(t, err)
		out[table] = string(canonical)
	}
	return out
}

func diffRows(before, after map[string]string) []string {
	var diffs []string
	for table := range before {
		if before[table] != after[table] {
			diffs = append(diffs, fmt.Sprintf(
				"table %s changed\n  before: %s\n  after:  %s", table, before[table], after[table]))
		}
	}
	sort.Strings(diffs)
	return diffs
}

// parseRows decodes one appRows table back into row maps for field-level
// assertions (exact retry outcomes, not just "something changed").
// Numbers stay json.Number: exact text, no float64 rounding.
func parseRows(t *testing.T, rows map[string]string, table string) []map[string]any {
	t.Helper()
	var parsed []map[string]any
	decoder := json.NewDecoder(strings.NewReader(rows[table]))
	decoder.UseNumber()
	require.NoError(t, decoder.Decode(&parsed), table)
	return parsed
}

// rowID extracts a row's id as int64 from its exact JSON number text.
func rowID(t *testing.T, row map[string]any) int64 {
	t.Helper()
	number, ok := row["id"].(json.Number)
	require.True(t, ok, "row id is not a JSON number: %v", row["id"])
	id, err := number.Int64()
	require.NoError(t, err)
	return id
}

func rowByID(t *testing.T, rows []map[string]any, id int64) map[string]any {
	t.Helper()
	for _, row := range rows {
		if rowID(t, row) == id {
			return row
		}
	}
	return nil
}

// assertRowsIdenticalExcept requires two snapshots to match table by
// table, allowing only the named (table, field) pairs to differ -- and
// for those, every other field of every row must still match exactly.
func assertRowsIdenticalExcept(t *testing.T, before, after map[string]string,
	allowed map[string]map[string]bool) {
	t.Helper()
	for table := range before {
		if before[table] == after[table] {
			continue
		}
		fields, ok := allowed[table]
		require.True(t, ok, "table %s changed unexpectedly\n  before: %s\n  after:  %s",
			table, before[table], after[table])
		beforeRows := parseRows(t, before, table)
		afterRows := parseRows(t, after, table)
		require.Len(t, afterRows, len(beforeRows), "table %s row count changed", table)
		for i := range beforeRows {
			for field, value := range beforeRows[i] {
				if fields[field] {
					continue
				}
				assert.Equal(t, value, afterRows[i][field],
					"table %s row %d field %s must not change", table, i, field)
			}
			for field := range afterRows[i] {
				_, existed := beforeRows[i][field]
				assert.True(t, existed || fields[field],
					"table %s row %d gained field %s", table, i, field)
			}
		}
	}
}

func (f *fixture) bucketSnapshot(t *testing.T) livekit.BucketSnapshot {
	t.Helper()
	snapshot, err := livekit.SnapshotBucket(f.bucketDir)
	require.NoError(t, err)
	return snapshot
}

func (f *fixture) writeObject(t *testing.T, rel string, content []byte) {
	t.Helper()
	path := filepath.Join(f.bucketDir, filepath.FromSlash(rel))
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o755))
	require.NoError(t, os.WriteFile(path, content, 0o644))
	require.NoError(t, os.Chtimes(path, livekit.SeedTime, livekit.SeedTime))
}

// seedBranchWithUpdate creates a branch with one checked update (row +
// bucket config files + CAS blobs), returning the branch id.
func (f *fixture) seedBranchWithUpdate(t *testing.T, branch string, updateID int64) int64 {
	t.Helper()
	ctx := context.Background()
	branchID, err := f.branches.InsertBranch(ctx, f.appID, branch)
	require.NoError(t, err)
	if _, err := f.branches.CreateRuntimeVersion(ctx, f.appID, livekit.RuntimeVersion); err != nil {
		var exists *repository.ErrResourceAlreadyExists
		require.True(t, errors.As(err, &exists), "create runtime version: %v", err)
	}
	uuidValue := uuid.NewString()
	mapping := livekit.AssetMapping(branch, types.PlatformIOS)
	inserted, err := f.updates.ImportUpdate(ctx, repository.ImportUpdateParams{
		AppId: f.appID, UpdateId: updateID, BranchName: branch,
		RuntimeVersion: livekit.RuntimeVersion, UpdateType: types.NormalUpdate,
		Platform: types.PlatformIOS, CommitHash: "judgecommit", Message: "judge seed",
		CreatedAt: livekit.SeedTime, CheckedAt: livekit.CheckedTime,
		UpdateUUID: &uuidValue, AssetMapping: mapping,
	})
	require.NoError(t, err)
	require.True(t, inserted)
	prefix := fmt.Sprintf("%s/%s/%s/%d/", f.appID, branch, livekit.RuntimeVersion, updateID)
	f.writeObject(t, prefix+"metadata.json", livekit.MetadataJSON(branch))
	f.writeObject(t, prefix+"expoConfig.json", []byte(livekit.ExpoConfigJSON))
	f.writeObject(t, f.appID+"/cas/"+mapping.LaunchAsset.Hash,
		livekit.LaunchContent(branch, types.PlatformIOS))
	f.writeObject(t, f.appID+"/cas/"+mapping.Assets[0].Hash, livekit.AssetContent)
	return branchID
}

func (f *fixture) rolloutService() *services.RolloutService {
	return services.NewRolloutService(f.rollouts, f.channels, f.updates, f.deploymentService())
}

func (f *fixture) deploymentService() *services.DeploymentService {
	branchService := services.NewBranchService(
		f.branches, f.channels, f.updates, f.rollouts,
		bucket.GetBucket().UpdateStore, bucket.GetBucket().PatchStore)
	return services.NewDeploymentService(
		branchService, services.NewUpdateService(f.updates), f.updates,
		bucket.GetBucket().BlobStore, bucket.GetBucket().UpdateStore, nil)
}

// installFailTrigger makes one statement shape fail inside the database,
// scoped to this fixture's rows, and returns the cleanup. This is the
// fault injection point: the failure lands after earlier statements of
// the same transaction/statement have already executed.
func (f *fixture) installFailTrigger(t *testing.T, name, table, definition string) func() {
	t.Helper()
	ctx := context.Background()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	fn := "judge_fail_" + name + "_" + suffix
	trigger := "judge_trg_" + name + "_" + suffix
	_, err := f.pool.Exec(ctx, fmt.Sprintf(`
		CREATE FUNCTION %s() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'judge injected failure (%s)'; END $$`, fn, name))
	require.NoError(t, err)
	_, err = f.pool.Exec(ctx, fmt.Sprintf(definition, trigger, fn))
	require.NoError(t, err)
	drop := func() {
		_, _ = f.pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON %s`, trigger, table))
		_, _ = f.pool.Exec(ctx, fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, fn))
	}
	t.Cleanup(drop)
	return drop
}

// requireInjectedFailure asserts the error is exactly the injected
// trigger failure (SQLSTATE P0001 raise_exception with our message),
// not some other error the sequence happened to produce.
func requireInjectedFailure(t *testing.T, err error, name string) {
	t.Helper()
	require.Error(t, err)
	var pgErr *pgconn.PgError
	require.True(t, errors.As(err, &pgErr), "expected a Postgres error, got: %v", err)
	assert.Equal(t, "P0001", pgErr.Code, "injected failure SQLSTATE")
	assert.Contains(t, pgErr.Message, "judge injected failure ("+name+")")
}

// Sequence 1a: channel rollout promotion failure must roll back the
// channel repoint; no partial promotion state may remain.
func TestChannelRolloutPromotionFailureRollsBack(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	mainID := f.seedBranchWithUpdate(t, "main", f.idBase+1)
	nextID := f.seedBranchWithUpdate(t, "next", f.idBase+11)
	channelID, err := f.channels.InsertChannel(ctx, f.appID, &mainID, "production")
	require.NoError(t, err)
	rolloutID := uuid.NewString()
	rows, err := f.rollouts.CreateChannelRollout(ctx, rolloutID, f.appID, "production", "next", 25)
	require.NoError(t, err)
	require.EqualValues(t, 1, rows)
	_ = channelID

	beforeRows := f.appRows(t)
	beforeBucket := f.bucketSnapshot(t)

	// Fail the rollout-row DELETE, i.e. the second statement of the
	// promotion transaction, after the channel repoint has executed.
	// Scoped to this fixture's rollout row only.
	dropTrigger := f.installFailTrigger(t, "promote", "channel_rollouts", fmt.Sprintf(`
		CREATE TRIGGER %%s BEFORE DELETE ON channel_rollouts
		FOR EACH ROW WHEN (OLD.id = '%s'::uuid)
		EXECUTE FUNCTION %%s()`, rolloutID))

	err = f.rolloutService().EndChannelRollout(ctx, f.appID, "production",
		services.ChannelRolloutOutcomePromote)
	requireInjectedFailure(t, err, "promote")

	afterRows := f.appRows(t)
	assert.Empty(t, diffRows(beforeRows, afterRows),
		"failed promotion left partial state: %v", diffRows(beforeRows, afterRows))
	assert.Empty(t, livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t)))

	// Negative control: simulate the partial promotion a broken
	// implementation would leave (channel repointed, rollout row kept)
	// and require the same comparison to detect it. Scoped to this
	// fixture's channel row, count-asserted, restored under defer so a
	// failed assertion cannot leave the channel repointed.
	func() {
		f.execScoped(t, 1,
			`UPDATE channels SET branch_id=$1 WHERE app_id=$2 AND name='production'`,
			nextID, f.appID)
		defer f.execScoped(t, 1,
			`UPDATE channels SET branch_id=$1 WHERE app_id=$2 AND name='production'`,
			mainID, f.appID)
		assert.NotEmpty(t, diffRows(beforeRows, f.appRows(t)),
			"negative control: partial promotion was not detected")
	}()
	require.Empty(t, diffRows(beforeRows, f.appRows(t)))

	// Retry without the fault: promotion completes exactly -- the channel
	// row's branch_id is the only field that changes anywhere, the
	// rollout row is gone, every other table and object is identical.
	dropTrigger()
	require.NoError(t, f.rolloutService().EndChannelRollout(ctx, f.appID, "production",
		services.ChannelRolloutOutcomePromote))
	promotedRows := f.appRows(t)
	beforeNoRollout := map[string]string{}
	afterNoRollout := map[string]string{}
	for table := range beforeRows {
		if table == "channel_rollouts" {
			continue // row removal asserted exactly below
		}
		beforeNoRollout[table] = beforeRows[table]
		afterNoRollout[table] = promotedRows[table]
	}
	assertRowsIdenticalExcept(t, beforeNoRollout, afterNoRollout,
		map[string]map[string]bool{"channels": {"branch_id": true}})
	beforeChannels := parseRows(t, beforeRows, "channels")
	afterChannels := parseRows(t, promotedRows, "channels")
	require.Len(t, afterChannels, len(beforeChannels))
	require.Len(t, afterChannels, 1)
	assert.Equal(t, json.Number(fmt.Sprint(nextID)), afterChannels[0]["branch_id"],
		"channel must point at the next branch exactly")
	assert.Len(t, parseRows(t, beforeRows, "channel_rollouts"), 1)
	assert.Empty(t, parseRows(t, promotedRows, "channel_rollouts"),
		"rollout row must be deleted by promotion")
	var mappedBranch string
	require.NoError(t, f.pool.QueryRow(ctx, `
		SELECT b.name FROM channels c JOIN branches b ON b.id=c.branch_id
		WHERE c.app_id=$1 AND c.name='production'`, f.appID).Scan(&mappedBranch))
	assert.Equal(t, "next", mappedBranch)
	rollout, err := f.rollouts.GetChannelRollout(ctx, f.appID, "production")
	require.NoError(t, err)
	assert.Nil(t, rollout)
	assert.Empty(t, livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t)))
}

// Sequence 1b: finishing a per-update rollout (100%) clears both platform
// rows atomically. The production UPDATE has no guaranteed row order, so
// the failure is injected on EACH platform in turn: whichever row the
// statement touches first, a failure on the other must not leave one
// platform promoted alone. The retry outcome is asserted row by row.
func TestUpdateRolloutFinishFailureRollsBack(t *testing.T) {
	for _, failPlatform := range []types.Platform{types.PlatformIOS, types.PlatformAndroid} {
		t.Run("fail_"+string(failPlatform), func(t *testing.T) {
			f := newFixture(t)
			if failPlatform == types.PlatformAndroid {
				f.idBase += 100000
			}
			ctx := context.Background()
			mainBranchID := f.seedBranchWithUpdate(t, "main", f.idBase+1)
			rolloutIDs := map[types.Platform]int64{}
			for _, platform := range []types.Platform{types.PlatformIOS, types.PlatformAndroid} {
				controlID := f.idBase + 101
				rolloutUpdateID := f.idBase + 201
				if platform == types.PlatformAndroid {
					controlID++
					rolloutUpdateID++
				}
				rolloutIDs[platform] = rolloutUpdateID
				control, err := f.updates.CreateUpdate(ctx, f.appID, controlID, "main",
					livekit.RuntimeVersion, platform, "judgecommit", "", nil)
				require.NoError(t, err)
				require.NoError(t, f.updates.MarkUpdateAsChecked(ctx, *control))
				rolloutUpdate, err := f.updates.CreateUpdateWithRollout(ctx, f.appID, rolloutUpdateID,
					"main", livekit.RuntimeVersion, platform, "judgecommit", "", 25, nil)
				require.NoError(t, err)
				require.NoError(t, f.updates.MarkUpdateAsChecked(ctx, *rolloutUpdate))
			}
			active, err := f.rollouts.GetActiveRolloutUpdates(ctx, f.appID, "main", livekit.RuntimeVersion)
			require.NoError(t, err)
			require.Len(t, active, 2)

			beforeRows := f.appRows(t)
			beforeBucket := f.bucketSnapshot(t)
			// Scoped to this fixture's branch row set (composite-key
			// scope): another app/branch finishing a rollout in the same
			// database must not trip this fixture's fault.
			dropTrigger := f.installFailTrigger(t, "finish", "updates", fmt.Sprintf(`
				CREATE TRIGGER %%s BEFORE UPDATE ON updates
				FOR EACH ROW WHEN (OLD.branch_id = %d
					AND NEW.platform = '%s'
					AND OLD.rollout_percentage IS NOT NULL
					AND NEW.rollout_percentage IS NULL)
				EXECUTE FUNCTION %%s()`, mainBranchID, failPlatform))

			_, err = f.rolloutService().SetUpdateRolloutPercentage(ctx, f.appID, "main",
				livekit.RuntimeVersion, 100, nil)
			requireInjectedFailure(t, err, "finish")
			assert.Empty(t, diffRows(beforeRows, f.appRows(t)),
				"failed finish left one platform promoted: %v", diffRows(beforeRows, f.appRows(t)))
			assert.Empty(t, livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t)))

			dropTrigger()
			_, err = f.rolloutService().SetUpdateRolloutPercentage(ctx, f.appID, "main",
				livekit.RuntimeVersion, 100, nil)
			require.NoError(t, err)
			active, err = f.rollouts.GetActiveRolloutUpdates(ctx, f.appID, "main", livekit.RuntimeVersion)
			require.NoError(t, err)
			assert.Empty(t, active)

			// Exact retry outcome: every table except updates is
			// byte-identical; updates keep every row, and the only field
			// that changed anywhere is rollout_percentage -> NULL on the
			// two rollout rows (checked_at and control_update_id are
			// retained by design).
			afterRows := f.appRows(t)
			for table := range beforeRows {
				if table != "updates" {
					assert.Equal(t, beforeRows[table], afterRows[table],
						"table %s must not change on rollout finish", table)
				}
			}
			beforeUpdates := parseRows(t, beforeRows, "updates")
			afterUpdates := parseRows(t, afterRows, "updates")
			require.Len(t, afterUpdates, len(beforeUpdates), "no update row may be deleted")
			for _, before := range beforeUpdates {
				id := rowID(t, before)
				after := rowByID(t, afterUpdates, id)
				require.NotNil(t, after, "update row %d vanished", id)
				for field, value := range before {
					if field == "rollout_percentage" &&
						(id == rolloutIDs[types.PlatformIOS] || id == rolloutIDs[types.PlatformAndroid]) {
						assert.Nil(t, after[field], "rollout row %d percentage must clear", id)
						continue
					}
					assert.Equal(t, value, after[field],
						"update %d field %s must be retained exactly", id, field)
				}
			}
			assert.Empty(t, livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t)))
		})
	}
}

// stagedPublish is one in-flight publish exactly as requestUploadUrl +
// uploads leave it: unchecked row + stored mapping, config files and the
// launch blob ONLY under .uploads/ (staged), asset blob already in CAS.
// Nothing sits in the final update folder yet. A decoy branch carries a
// checked update with the SAME id (legal under the composite primary
// key) so any unscoped mutation by id alone is caught.
type stagedPublish struct {
	f            *fixture
	previousID   string
	newUpdateID  int64
	mainBranchID int64
	prefix       string
	stagedPrefix string
	mapping      *types.UpdateAssetMapping
	launchV2     []byte
	params       services.ProcessUpdateParams
	servedID     func() string
}

func setupStagedPublish(t *testing.T) *stagedPublish {
	t.Helper()
	f := newFixture(t)
	ctx := context.Background()
	mainBranchID := f.seedBranchWithUpdate(t, "main", f.idBase+1)
	previousID := fmt.Sprint(f.idBase + 1)
	newUpdateID := f.idBase + 1001
	// Decoy: same update id on another branch, already checked. An
	// UPDATE ... WHERE id=$1 without branch_id would clear its
	// checked_at and make a published update invisible.
	f.seedBranchWithUpdate(t, "decoy", newUpdateID)

	// The serving read production uses: GetLatestUpdateForClient over the
	// cached GetLatestUpdateWithRollout envelope (expo_protocol_service
	// calls exactly this), not the separate repository GetLatestUpdate.
	updateService := services.NewUpdateService(f.updates)
	servedID := func() string {
		resolution, err := updateService.GetLatestUpdateForClient(ctx, f.appID, "main",
			livekit.RuntimeVersion, types.PlatformIOS, "judge-client")
		require.NoError(t, err)
		require.NotNil(t, resolution.Update, "a checked update must be served")
		return resolution.Update.UpdateId
	}
	require.Equal(t, previousID, servedID(), "previous update served (envelope now cached)")

	created, err := f.updates.CreateUpdate(ctx, f.appID, newUpdateID, "main",
		livekit.RuntimeVersion, types.PlatformIOS, "judgecommit2", "judge v2", nil)
	require.NoError(t, err)
	launchV2 := []byte("// judge bundle v2\n")
	mapping := livekit.AssetMapping("main", types.PlatformIOS)
	mapping.LaunchAsset.Hash = livekit.BlobHash(launchV2)
	mapping.LaunchAsset.Key = livekit.ManifestKey(launchV2)
	require.NoError(t, f.updates.StoreUpdateAssetMapping(ctx, *created, mapping))
	prefix := fmt.Sprintf("%s/main/%s/%d/", f.appID, livekit.RuntimeVersion, newUpdateID)
	stagedPrefix := prefix + ".uploads/"
	f.writeObject(t, stagedPrefix+"metadata.json", livekit.MetadataJSON("main"))
	f.writeObject(t, stagedPrefix+"expoConfig.json", []byte(livekit.ExpoConfigJSON))
	f.writeObject(t, stagedPrefix+mapping.LaunchAsset.Hash, launchV2)
	return &stagedPublish{
		f: f, previousID: previousID, newUpdateID: newUpdateID,
		mainBranchID: mainBranchID, prefix: prefix, stagedPrefix: stagedPrefix,
		mapping: mapping, launchV2: launchV2,
		params: services.ProcessUpdateParams{
			RequestID: "judge-stateful", AppID: f.appID, BranchName: "main",
			Platform: types.PlatformIOS, RuntimeVersion: livekit.RuntimeVersion,
			UpdateID: fmt.Sprint(newUpdateID),
		},
		servedID: servedID,
	}
}

// assertDBUnchangedByFailedPublish: nothing changed except possibly the
// runtime-version upsert's updated_at (the publish path upserts
// branch+runtime before verify; that touch is pinned exactly, not waved
// through).
func (s *stagedPublish) assertDBUnchangedByFailedPublish(t *testing.T,
	beforeRows map[string]string) {
	t.Helper()
	assertRowsIdenticalExcept(t, beforeRows, s.f.appRows(t),
		map[string]map[string]bool{
			"runtime_versions": {"updated_at": true},
		})
}

func (s *stagedPublish) assertInvisible(t *testing.T) {
	t.Helper()
	assert.Equal(t, s.previousID, s.servedID(),
		"unverified update must stay invisible (cached)")
	require.NoError(t, cache.GetCache().Clear())
	assert.Equal(t, s.previousID, s.servedID(),
		"unverified update must stay invisible (uncached)")
}

// prematureCheckControl is the real-mutation negative control: checking
// the new update early MUST become visible through the serving read,
// proving the invisibility assertions can go red. The mutation is
// scoped by the composite key (branch_id, id), count-asserted, and
// restored under defer; the decoy branch's same-id row must keep its
// checked_at throughout.
func (s *stagedPublish) prematureCheckControl(t *testing.T) {
	t.Helper()
	f := s.f
	decoyBranchID := f.branchID(t, "decoy")
	decoyCheckedAt := func() *string {
		var checkedAt *string
		require.NoError(t, f.pool.QueryRow(context.Background(),
			`SELECT checked_at::text FROM updates WHERE branch_id=$1 AND id=$2`,
			decoyBranchID, s.newUpdateID).Scan(&checkedAt))
		return checkedAt
	}
	decoyBefore := decoyCheckedAt()
	require.NotNil(t, decoyBefore, "decoy update must start checked")
	func() {
		f.execScoped(t, 1,
			`UPDATE updates SET checked_at = now() WHERE branch_id=$1 AND id=$2`,
			s.mainBranchID, s.newUpdateID)
		defer func() {
			f.execScoped(t, 1,
				`UPDATE updates SET checked_at = NULL WHERE branch_id=$1 AND id=$2`,
				s.mainBranchID, s.newUpdateID)
			require.NoError(t, cache.GetCache().Clear())
		}()
		require.NoError(t, cache.GetCache().Clear())
		assert.Equal(t, fmt.Sprint(s.newUpdateID), s.servedID(),
			"negative control: prematurely checked update was not detected by serving read")
		assert.Equal(t, decoyBefore, decoyCheckedAt(),
			"decoy same-id row on another branch must be untouched")
	}()
	assert.Equal(t, decoyBefore, decoyCheckedAt(),
		"decoy same-id row must keep its checked_at after restore")
	assert.Equal(t, s.previousID, s.servedID(),
		"restored state must serve the previous update")
}

// assertExactPublishedState verifies the retry's final state exactly:
// DB rows identical to before except the new row's checked_at/update_uuid
// (and the runtime upsert touch), bucket object set and contents exactly
// the expected final set -- staged objects discarded, final config and
// CAS launch blob present with exact bytes, every pre-existing object
// byte- and mtime-identical.
func (s *stagedPublish) assertExactPublishedState(t *testing.T,
	beforeRows map[string]string, beforeBucket livekit.BucketSnapshot,
	updateUUID string) {
	t.Helper()
	f := s.f
	finalRows := f.appRows(t)
	beforeNoUpdates := map[string]string{}
	afterNoUpdates := map[string]string{}
	for table := range beforeRows {
		if table == "updates" {
			continue // per-row composite-key comparison below
		}
		beforeNoUpdates[table] = beforeRows[table]
		afterNoUpdates[table] = finalRows[table]
	}
	assertRowsIdenticalExcept(t, beforeNoUpdates, afterNoUpdates,
		map[string]map[string]bool{"runtime_versions": {"updated_at": true}})
	// Updates: every row keyed by (branch_id, id) must be field-identical
	// except the published main-branch row's checked_at/update_uuid. The
	// decoy row sharing the id must not change at all.
	keyOf := func(row map[string]any) string {
		return fmt.Sprintf("%v/%d", row["branch_id"], rowID(t, row))
	}
	beforeByKey := map[string]map[string]any{}
	for _, row := range parseRows(t, beforeRows, "updates") {
		beforeByKey[keyOf(row)] = row
	}
	afterByKey := map[string]map[string]any{}
	for _, row := range parseRows(t, finalRows, "updates") {
		afterByKey[keyOf(row)] = row
	}
	require.Equal(t, len(beforeByKey), len(afterByKey), "update row count must not change")
	publishedKey := fmt.Sprintf("%d/%d", s.mainBranchID, s.newUpdateID)
	for key, before := range beforeByKey {
		after, ok := afterByKey[key]
		require.True(t, ok, "update row %s vanished", key)
		for field, value := range before {
			if key == publishedKey && (field == "checked_at" || field == "update_uuid") {
				continue
			}
			assert.Equal(t, value, after[field],
				"update %s field %s must be retained exactly", key, field)
		}
	}
	newRow := afterByKey[publishedKey]
	require.NotNil(t, newRow)
	assert.NotNil(t, newRow["checked_at"], "published row must be checked")
	assert.Equal(t, updateUUID, newRow["update_uuid"])
	require.NotEmpty(t, parseRows(t, finalRows, "runtime_versions"))

	expected := livekit.BucketSnapshot{}
	for path, object := range beforeBucket {
		if strings.HasPrefix(path, s.stagedPrefix) {
			continue // staged objects are discarded on publish
		}
		expected[path] = object
	}
	sha := func(content []byte) string {
		sum := sha256.Sum256(content)
		return hex.EncodeToString(sum[:])
	}
	for path, content := range map[string][]byte{
		s.prefix + "metadata.json":                     livekit.MetadataJSON("main"),
		s.prefix + "expoConfig.json":                   []byte(livekit.ExpoConfigJSON),
		f.appID + "/cas/" + s.mapping.LaunchAsset.Hash: s.launchV2,
	} {
		if existing, ok := expected[path]; ok {
			// Already accepted before the retry: must be untouched.
			assert.Equal(t, sha(content), existing.SHA256, "object %s content", path)
			continue
		}
		expected[path] = livekit.BucketObject{
			Size: int64(len(content)), SHA256: sha(content), MtimeNs: "<new>",
		}
	}
	finalBucket := f.bucketSnapshot(t)
	assert.Equal(t, sortedKeys(expected), sortedKeys(finalBucket),
		"final bucket object set must be exact")
	for path, want := range expected {
		got, ok := finalBucket[path]
		if !assert.True(t, ok, "final object %s must exist", path) {
			continue
		}
		assert.Equal(t, want.Size, got.Size, "object %s size", path)
		assert.Equal(t, want.SHA256, got.SHA256, "object %s content", path)
		// The final config pair is re-accepted from staging on the retry
		// (AcceptUploads runs again), so its mtime legitimately moves;
		// content above stays exact. Every other pre-existing object
		// must be untouched, mtime included.
		reAccepted := path == s.prefix+"metadata.json" ||
			path == s.prefix+"expoConfig.json"
		if want.MtimeNs != "<new>" && !reAccepted {
			assert.Equal(t, want.MtimeNs, got.MtimeNs,
				"pre-existing object %s must not be rewritten", path)
		}
	}
	for path := range finalBucket {
		assert.NotContains(t, path, "/.uploads/", "staged object %s must be discarded", path)
	}
}

func sortedKeys(snapshot livekit.BucketSnapshot) []string {
	keys := make([]string, 0, len(snapshot))
	for key := range snapshot {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// Sequence 2a: AcceptUploads failure (staged config cannot be copied
// into place) preserves the staged upload, keeps the update invisible,
// and the retry publishes it.
func TestPublishAcceptUploadsFailureRetainsStagedUpload(t *testing.T) {
	s := setupStagedPublish(t)
	f := s.f
	ctx := context.Background()

	// Transient fault: a directory where the accepted expoConfig.json
	// belongs, so AcceptUploads cannot copy the staged file into place.
	expoConfigDir := filepath.Join(f.bucketDir,
		filepath.FromSlash(s.prefix+"expoConfig.json"))
	require.NoError(t, os.MkdirAll(expoConfigDir, 0o755))

	// Direct verification of this state is classified transient.
	created, err := f.updates.GetUpdate(ctx, f.appID, "main",
		livekit.RuntimeVersion, fmt.Sprint(s.newUpdateID))
	require.NoError(t, err)
	require.NotNil(t, created)
	f.writeObject(t, s.prefix+"metadata.json", livekit.MetadataJSON("main"))
	verifyErr := update.VerifyUploadedUpdate(ctx, *created, s.mapping)
	assert.True(t, errors.Is(verifyErr, update.ErrExpoConfigUnreadable),
		"unreadable expoConfig must classify transient, got: %v", verifyErr)
	require.NoError(t, os.Remove(filepath.Join(f.bucketDir,
		filepath.FromSlash(s.prefix+"metadata.json"))))

	beforeRows := f.appRows(t)
	beforeBucket := f.bucketSnapshot(t)
	_, err = f.deploymentService().ProcessUploadedUpdate(ctx, s.params)
	require.Error(t, err, "publish with un-acceptable staged expoConfig must fail")
	// The failure is the acceptance copy, before verification: it must
	// not be classified as a verification outcome of either kind.
	assert.False(t, errors.Is(err, update.ErrExpoConfigUnreadable),
		"acceptance failure must not masquerade as verification-unavailable: %v", err)
	assert.False(t, errors.Is(err, update.ErrBlobVerificationUnavailable),
		"acceptance failure must not masquerade as verification-unavailable: %v", err)
	assert.False(t, errors.Is(err, services.ErrInvalidUpdate),
		"acceptance failure must not be classified invalid-update: %v", err)

	s.assertDBUnchangedByFailedPublish(t, beforeRows)
	// Bucket: exactly one object appeared -- metadata.json accepted from
	// staging before the expoConfig copy failed. Every staged object is
	// byte-identical; a mutation discarding staged uploads on transient
	// failure is caught here and by the retry below.
	bucketDiffs := livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t))
	assert.Equal(t,
		[]string{"object created: " + s.prefix + "metadata.json"},
		bucketDiffs, "transient failure bucket diff must be exactly the accepted metadata")
	for _, staged := range []string{"metadata.json", "expoConfig.json", s.mapping.LaunchAsset.Hash} {
		_, statErr := os.Stat(filepath.Join(f.bucketDir,
			filepath.FromSlash(s.stagedPrefix+staged)))
		assert.NoError(t, statErr, "staged upload %s must be preserved", staged)
	}
	info, err := os.Stat(expoConfigDir)
	require.NoError(t, err)
	assert.True(t, info.IsDir(), "fault placeholder must be preserved")

	s.assertInvisible(t)
	s.prematureCheckControl(t)

	// Storage recovers; the retry publishes the same staged upload. The
	// envelope cache is warm with the previous update: publish must
	// invalidate it, with no manual clear here.
	retryRows := f.appRows(t)
	retryBucket := f.bucketSnapshot(t)
	require.NoError(t, os.Remove(expoConfigDir))
	updateUUID, err := f.deploymentService().ProcessUploadedUpdate(ctx, s.params)
	require.NoError(t, err)
	assert.NotEmpty(t, updateUUID)
	assert.Equal(t, fmt.Sprint(s.newUpdateID), s.servedID(),
		"retry must publish and invalidate the cached envelope")
	s.assertExactPublishedState(t, retryRows, retryBucket, updateUUID)

	// Give the manifest pre-warm goroutines a moment; they only read, but
	// a late cache write must not leak into the next test's bucket/env.
	time.Sleep(100 * time.Millisecond)
}

// Sequence 2b: verification-unavailable AFTER acceptance succeeded. The
// staged config files accept cleanly, then blob verification hits a
// storage failure promoting the launch blob (its staged object is a
// directory, so the promote copy fails with a storage error, not a
// missing/mismatched upload). The service must surface the transient
// sentinel and KEEP the upload folder -- a mutation deleting the folder
// in this branch is caught by the staged-object and retry assertions.
func TestPublishVerificationUnavailableRetainsUpload(t *testing.T) {
	s := setupStagedPublish(t)
	f := s.f
	ctx := context.Background()

	// Fault: replace the staged launch blob file with a directory.
	stagedBlob := filepath.Join(f.bucketDir,
		filepath.FromSlash(s.stagedPrefix+s.mapping.LaunchAsset.Hash))
	require.NoError(t, os.Remove(stagedBlob))
	require.NoError(t, os.MkdirAll(stagedBlob, 0o755))

	beforeRows := f.appRows(t)
	beforeBucket := f.bucketSnapshot(t)
	_, err := f.deploymentService().ProcessUploadedUpdate(ctx, s.params)
	require.Error(t, err, "publish with unverifiable launch blob must fail")
	assert.True(t, errors.Is(err, update.ErrBlobVerificationUnavailable),
		"service must surface the verification-unavailable sentinel, got: %v", err)
	assert.False(t, errors.Is(err, services.ErrInvalidUpdate),
		"transient verification failure must not be classified invalid-update: %v", err)

	s.assertDBUnchangedByFailedPublish(t, beforeRows)
	// Bucket: acceptance succeeded, so exactly the two final config
	// objects appeared; every staged object survived (the folder was
	// NOT deleted), and no CAS launch blob was stored.
	bucketDiffs := livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t))
	assert.Equal(t, []string{
		"object created: " + s.prefix + "expoConfig.json",
		"object created: " + s.prefix + "metadata.json",
	}, bucketDiffs, "verification failure must retain the whole upload folder")
	for _, staged := range []string{"metadata.json", "expoConfig.json"} {
		_, statErr := os.Stat(filepath.Join(f.bucketDir,
			filepath.FromSlash(s.stagedPrefix+staged)))
		assert.NoError(t, statErr, "staged upload %s must be preserved", staged)
	}
	info, err := os.Stat(stagedBlob)
	require.NoError(t, err)
	assert.True(t, info.IsDir(), "staged blob placeholder must be preserved")
	_, casErr := os.Stat(filepath.Join(f.bucketDir,
		filepath.FromSlash(f.appID+"/cas/"+s.mapping.LaunchAsset.Hash)))
	assert.True(t, os.IsNotExist(casErr), "CAS launch blob must not exist yet")

	s.assertInvisible(t)

	// Storage recovers: the real staged blob lands, the retry publishes
	// the same upload and invalidates the cached envelope.
	retryRows := f.appRows(t)
	retryBucket := f.bucketSnapshot(t)
	require.NoError(t, os.Remove(stagedBlob))
	f.writeObject(t, s.stagedPrefix+s.mapping.LaunchAsset.Hash, s.launchV2)
	updateUUID, err := f.deploymentService().ProcessUploadedUpdate(ctx, s.params)
	require.NoError(t, err)
	assert.NotEmpty(t, updateUUID)
	assert.Equal(t, fmt.Sprint(s.newUpdateID), s.servedID(),
		"retry must publish and invalidate the cached envelope")
	s.assertExactPublishedState(t, retryRows, retryBucket, updateUUID)

	time.Sleep(100 * time.Millisecond)
}
