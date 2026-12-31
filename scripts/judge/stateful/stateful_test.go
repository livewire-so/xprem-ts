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
//  2. Transient publish failure keeps the STAGED upload, keeps the update
//     invisible through the real manifest-serving read
//     (GetLatestUpdateForClient over the cached rollout query), and a
//     retry publishes it. Uploads sit only under .uploads/ exactly as
//     upload URLs leave them; the transient fault is a directory where
//     the accepted expoConfig.json belongs, so AcceptUploads cannot copy
//     the staged file into place (and direct verification classifies the
//     same state ErrExpoConfigUnreadable).
//
// Negative controls are part of each test: a deliberately corrupted state
// (simulated partial promotion, a visibility expectation inverted) must be
// detected by the same comparison helpers that assert the real invariants,
// proving the judge can go red.
//
// Requires TEST_DATABASE_URL (a dedicated judge database; created when
// missing). In CI an unset variable is a failure, never a skip.
package stateful_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"xprem/internal/bucket"
	"xprem/internal/cache"
	"xprem/internal/database/postgres"
	"xprem/internal/database/postgres/pgtest"
	"xprem/internal/repository"
	"xprem/internal/services"
	"xprem/internal/types"
	"xprem/internal/update"
	"xprem/scripts/judge/livekit"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMain(m *testing.M) {
	os.Exit(pgtest.RunSerialized(m))
}

var migrateOnce sync.Once

type fixture struct {
	pool      *pgxpool.Pool
	appID     string
	bucketDir string
	// Update ids are epoch-millis shaped and the derived update UUID is
	// globally unique, so ids must differ across runs sharing one judge
	// database; a wall-clock base (as real publishes use) guarantees that.
	idBase   int64
	apps     *repository.PostgresAppRepository
	branches *repository.PostgresBranchRepository
	channels *repository.PostgresChannelRepository
	updates  *repository.PostgresUpdateRepository
	rollouts *repository.PostgresRolloutRepository
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("TEST_DATABASE_URL must be set in CI: the stateful judge sequences must run, not skip")
		}
		t.Skip("TEST_DATABASE_URL not set; start a Postgres and set it to run the stateful judge sequences")
	}
	ensureDatabase(t, dbURL)
	t.Setenv("ADMIN_EMAIL", "judge-admin@example.com")
	t.Setenv("ADMIN_PASSWORD", "Judge-Admin-Password-1!")
	t.Setenv("DB_KEYS_MASTER_KEY_B64", "anVkZ2UtbWFzdGVyLWtleS0zMi1ieXRlcy10ZXN0ISE=")
	migrateOnce.Do(func() { postgres.RunDBMigrations(dbURL) })

	pool, err := livekit.OpenPool(context.Background(), dbURL)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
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
	_, err = pool.Exec(context.Background(),
		`INSERT INTO apps (id, name) VALUES ($1, 'judge-stateful')`, f.appID)
	require.NoError(t, err)
	return f
}

func ensureDatabase(t *testing.T, dbURL string) {
	t.Helper()
	parsed, err := url.Parse(dbURL)
	require.NoError(t, err)
	name := strings.TrimPrefix(parsed.Path, "/")
	require.NotEmpty(t, name)
	admin := *parsed
	admin.Path = "/postgres"
	require.NoError(t, livekit.EnsureDatabase(context.Background(), admin.String(), name))
}

// appRows snapshots the publish-state rows belonging to this fixture's app
// in canonical JSON form, for exact before/after comparison.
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
		require.NoError(t, json.Unmarshal(raw, &normalized), table)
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
	return diffs
}

// parseRows decodes one appRows table back into row maps for field-level
// assertions (exact retry outcomes, not just "something changed").
func parseRows(t *testing.T, rows map[string]string, table string) []map[string]any {
	t.Helper()
	var parsed []map[string]any
	require.NoError(t, json.Unmarshal([]byte(rows[table]), &parsed), table)
	return parsed
}

func rowByID(rows []map[string]any, id int64) map[string]any {
	for _, row := range rows {
		if value, ok := row["id"].(float64); ok && int64(value) == id {
			return row
		}
	}
	return nil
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
func (f *fixture) installFailTrigger(t *testing.T, name, definition string) func() {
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
		_, _ = f.pool.Exec(ctx, fmt.Sprintf(`DROP TRIGGER IF EXISTS %s ON %s`, trigger,
			map[string]string{"promote": "channel_rollouts", "finish": "updates"}[name]))
		_, _ = f.pool.Exec(ctx, fmt.Sprintf(`DROP FUNCTION IF EXISTS %s()`, fn))
	}
	t.Cleanup(drop)
	return drop
}

// Sequence 1a: channel rollout promotion failure must roll back the
// channel repoint; no partial promotion state may remain.
func TestChannelRolloutPromotionFailureRollsBack(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	mainID := f.seedBranchWithUpdate(t, "main", f.idBase+1)
	f.seedBranchWithUpdate(t, "next", f.idBase+11)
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
	dropTrigger := f.installFailTrigger(t, "promote", fmt.Sprintf(`
		CREATE TRIGGER %%s BEFORE DELETE ON channel_rollouts
		FOR EACH ROW WHEN (OLD.id = '%s'::uuid)
		EXECUTE FUNCTION %%s()`, rolloutID))

	err = f.rolloutService().EndChannelRollout(ctx, f.appID, "production",
		services.ChannelRolloutOutcomePromote)
	require.Error(t, err, "promotion with injected delete failure must fail")
	assert.Contains(t, err.Error(), "judge injected failure")

	afterRows := f.appRows(t)
	assert.Empty(t, diffRows(beforeRows, afterRows),
		"failed promotion left partial state: %v", diffRows(beforeRows, afterRows))
	assert.Empty(t, livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t)))

	// Negative control: simulate the partial promotion a broken
	// implementation would leave (channel repointed, rollout row kept)
	// and require the same comparison to detect it.
	var nextID int64
	require.NoError(t, f.pool.QueryRow(ctx,
		`SELECT id FROM branches WHERE app_id=$1 AND name='next'`, f.appID).Scan(&nextID))
	_, err = f.pool.Exec(ctx,
		`UPDATE channels SET branch_id=$1 WHERE app_id=$2 AND name='production'`, nextID, f.appID)
	require.NoError(t, err)
	assert.NotEmpty(t, diffRows(beforeRows, f.appRows(t)),
		"negative control: partial promotion was not detected")
	_, err = f.pool.Exec(ctx,
		`UPDATE channels SET branch_id=$1 WHERE app_id=$2 AND name='production'`, mainID, f.appID)
	require.NoError(t, err)
	require.Empty(t, diffRows(beforeRows, f.appRows(t)))

	// Retry without the fault: promotion completes exactly.
	dropTrigger()
	require.NoError(t, f.rolloutService().EndChannelRollout(ctx, f.appID, "production",
		services.ChannelRolloutOutcomePromote))
	promotedRows := f.appRows(t)
	diffs := diffRows(beforeRows, promotedRows)
	require.Len(t, diffs, 2, "promotion should change exactly channels+channel_rollouts: %v", diffs)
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
			f.seedBranchWithUpdate(t, "main", f.idBase+1)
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
			dropTrigger := f.installFailTrigger(t, "finish", fmt.Sprintf(`
				CREATE TRIGGER %%s BEFORE UPDATE ON updates
				FOR EACH ROW WHEN (NEW.platform = '%s'
					AND OLD.rollout_percentage IS NOT NULL
					AND NEW.rollout_percentage IS NULL)
				EXECUTE FUNCTION %%s()`, failPlatform))

			_, err = f.rolloutService().SetUpdateRolloutPercentage(ctx, f.appID, "main",
				livekit.RuntimeVersion, 100, nil)
			require.Error(t, err, "finish with injected failure must fail")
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
				id := int64(before["id"].(float64))
				after := rowByID(afterUpdates, id)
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

// Sequence 2: transient publish failure preserves the staged upload,
// keeps the update invisible through the real manifest-serving read path,
// and the retry publishes it.
func TestPublishVerificationTransientFailureRetainsUpload(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.seedBranchWithUpdate(t, "main", f.idBase+1)
	previousID := fmt.Sprint(f.idBase + 1)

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

	// The new publish exactly as requestUploadUrl + uploads leave it:
	// unchecked row + stored mapping, config files and the launch blob
	// ONLY under .uploads/ (staged), asset blob already in CAS. Nothing
	// sits in the final update folder yet.
	newUpdateID := f.idBase + 1001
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
	// Transient fault: a directory where the accepted expoConfig.json
	// belongs, so AcceptUploads cannot copy the staged file into place.
	expoConfigDir := filepath.Join(f.bucketDir, filepath.FromSlash(prefix+"expoConfig.json"))
	require.NoError(t, os.MkdirAll(expoConfigDir, 0o755))

	// Direct verification of this state is classified transient.
	f.writeObject(t, prefix+"metadata.json", livekit.MetadataJSON("main"))
	verifyErr := update.VerifyUploadedUpdate(ctx, *created, mapping)
	assert.True(t, errors.Is(verifyErr, update.ErrExpoConfigUnreadable),
		"unreadable expoConfig must classify transient, got: %v", verifyErr)
	require.NoError(t, os.Remove(filepath.Join(f.bucketDir,
		filepath.FromSlash(prefix+"metadata.json"))))

	beforeRows := f.appRows(t)
	beforeBucket := f.bucketSnapshot(t)
	params := services.ProcessUpdateParams{
		RequestID: "judge-stateful", AppID: f.appID, BranchName: "main",
		Platform: types.PlatformIOS, RuntimeVersion: livekit.RuntimeVersion,
		UpdateID: fmt.Sprint(newUpdateID),
	}
	_, err = f.deploymentService().ProcessUploadedUpdate(ctx, params)
	require.Error(t, err, "publish with un-acceptable staged expoConfig must fail")

	// DB: nothing changed except possibly the runtime-version upsert's
	// updated_at (the publish path upserts branch+runtime before verify;
	// that touch is pinned exactly, not waved through).
	afterRows := f.appRows(t)
	for _, diff := range diffRows(beforeRows, afterRows) {
		require.True(t, strings.HasPrefix(diff, "table runtime_versions changed"),
			"transient failure changed DB rows: %s", diff)
	}
	if beforeRows["runtime_versions"] != afterRows["runtime_versions"] {
		before := parseRows(t, beforeRows, "runtime_versions")
		after := parseRows(t, afterRows, "runtime_versions")
		require.Len(t, after, len(before))
		for i := range before {
			for field, value := range before[i] {
				if field == "updated_at" {
					continue
				}
				assert.Equal(t, value, after[i][field],
					"runtime_versions field %s must not change", field)
			}
		}
	}
	// Bucket: exactly one object appeared -- metadata.json accepted from
	// staging before the expoConfig copy failed. Every staged object is
	// byte-identical; a mutation discarding staged uploads on transient
	// failure is caught here and by the retry below.
	bucketDiffs := livekit.DiffBucketSnapshots(beforeBucket, f.bucketSnapshot(t))
	assert.Equal(t,
		[]string{"object created: " + prefix + "metadata.json"},
		bucketDiffs, "transient failure bucket diff must be exactly the accepted metadata")
	for _, staged := range []string{"metadata.json", "expoConfig.json", mapping.LaunchAsset.Hash} {
		_, statErr := os.Stat(filepath.Join(f.bucketDir,
			filepath.FromSlash(stagedPrefix+staged)))
		assert.NoError(t, statErr, "staged upload %s must be preserved", staged)
	}
	info, err := os.Stat(expoConfigDir)
	require.NoError(t, err)
	assert.True(t, info.IsDir(), "fault placeholder must be preserved")

	// Invisible through the serving path, cached envelope and fresh
	// rollout query alike.
	assert.Equal(t, previousID, servedID(), "unverified update must stay invisible (cached)")
	require.NoError(t, cache.GetCache().Clear())
	assert.Equal(t, previousID, servedID(), "unverified update must stay invisible (uncached)")

	// Negative control (real mutation): prematurely checking the new
	// update MUST become visible through the same serving read, proving
	// the invisibility assertions above can go red. Then restore exactly.
	_, err = f.pool.Exec(ctx,
		`UPDATE updates SET checked_at = now() WHERE id = $1`, newUpdateID)
	require.NoError(t, err)
	require.NoError(t, cache.GetCache().Clear())
	assert.Equal(t, fmt.Sprint(newUpdateID), servedID(),
		"negative control: prematurely checked update was not detected by serving read")
	_, err = f.pool.Exec(ctx,
		`UPDATE updates SET checked_at = NULL WHERE id = $1`, newUpdateID)
	require.NoError(t, err)
	require.NoError(t, cache.GetCache().Clear())
	assert.Equal(t, previousID, servedID(), "restored state must serve the previous update")

	// Storage recovers; the retry publishes the same staged upload. The
	// envelope cache is warm with the previous update: publish must
	// invalidate it, with no manual clear here.
	require.NoError(t, os.Remove(expoConfigDir))
	updateUUID, err := f.deploymentService().ProcessUploadedUpdate(ctx, params)
	require.NoError(t, err)
	assert.NotEmpty(t, updateUUID)
	assert.Equal(t, fmt.Sprint(newUpdateID), servedID(),
		"retry must publish and invalidate the cached envelope")

	// Exact final state: row checked, staged objects discarded, final
	// config + CAS launch blob in place, runtime_versions present.
	finalRows := f.appRows(t)
	newRow := rowByID(parseRows(t, finalRows, "updates"), newUpdateID)
	require.NotNil(t, newRow)
	assert.NotNil(t, newRow["checked_at"], "published row must be checked")
	assert.Equal(t, updateUUID, newRow["update_uuid"])
	require.NotEmpty(t, parseRows(t, finalRows, "runtime_versions"))
	finalBucket := f.bucketSnapshot(t)
	for path := range finalBucket {
		assert.NotContains(t, path, "/.uploads/", "staged object %s must be discarded", path)
	}
	for _, final := range []string{
		prefix + "metadata.json",
		prefix + "expoConfig.json",
		f.appID + "/cas/" + mapping.LaunchAsset.Hash,
	} {
		_, ok := finalBucket[final]
		assert.True(t, ok, "final object %s must exist", final)
	}

	// Give the manifest pre-warm goroutines a moment; they only read, but
	// a late cache write must not leak into the next test's bucket/env.
	time.Sleep(100 * time.Millisecond)
}
