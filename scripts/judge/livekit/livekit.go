// Package livekit is the deterministic seed and state-snapshot toolkit for
// the live judge gates (stage 1 remaining gates 1 and 2):
//
//   - Seed builds one fully deterministic control-plane state: a fixed app
//     holding the two fixture signing keys (main + secondary, sealed through
//     the same keyStore path production uses), a channel mapped to a branch
//     with branch surfing enabled, a second surfable branch, a separate
//     channel carrying an active channel rollout (fixed rollout-row UUID,
//     hence a known bucketing salt, with boundary client ids on both sides
//     of the percentage) and a surf-blocked channel (surfing disabled), so
//     rollout/surfing cases never disturb the plain production channel,
//     checked updates
//     for both platforms on both branches (fixed row ids, UUIDs, timestamps),
//     content-addressed blobs and update-folder config files with fixed
//     object timestamps, and API keys with known test-only plaintexts.
//     Seeding two fresh databases and bucket directories with it produces
//     wire-identical servers; the only bytes that differ are the AES-GCM
//     sealed key ciphertexts (random nonce by design, never served).
//   - SnapshotDB / SnapshotBucket capture canonical, comparable state so a
//     sequence can assert exactly what changed per step (DB rows and object
//     contents), including "nothing changed".
//
// Everything here is test-only fixture material. The signing keys come from
// scripts/judge/fixtures/signing.json and are public; the API key plaintexts
// below are equally public and must never exist outside a judge database.
package livekit

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"xprem/config"
	"xprem/internal/crypto"
	"xprem/internal/database"
	"xprem/internal/database/postgres"
	"xprem/internal/database/postgres/pgdb"
	"xprem/internal/keyStore"
	"xprem/internal/repository"
	"xprem/internal/types"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Fixed seed identity. AppID/channel/runtime/branch/keyids match the
// defaults frozen in fixtures/blackbox-cases.json.
const (
	AppID       = "00000000-0000-4000-8000-000000000001"
	OtherAppID  = "00000000-0000-4000-8000-000000000002"
	ChannelName = "production"
	// RolloutChannelName is mapped to BranchName and carries the active
	// channel rollout to PreviewBranch; SurfBlockedChannelName is mapped
	// to BranchName with branch surfing disabled. Separate channels keep
	// the production cases (no rollout in play, surfing enabled) intact.
	RolloutChannelName     = "rollout"
	SurfBlockedChannelName = "surf-blocked"
	BranchName             = "main"
	PreviewBranch          = "preview"
	RuntimeVersion         = "1.0.0"
	MainKeyID              = "main"
	SecondaryKeyID         = "secondary"
	InstanceID             = "00000000-0000-4000-8000-0000000000aa"
)

// Active channel rollout on RolloutChannelName: BranchName is the mapped
// (default) branch, PreviewBranch the rollout branch. The rollout row UUID
// is the bucketing salt (internal/rollout.Bucket), fixed here so the
// boundary client ids below are known constants of the fixture, not
// values a run must search for. Buckets at ChannelRolloutPercentage:
// RolloutInClientID 0.4999990280... (in, strict <), RolloutOutClientID
// 0.5000002312... (out); both within 1e-6 of the 50% threshold, so a
// comparator or salt mistake flips the served branch. An empty client id
// buckets to 1.0 and is always out.
const (
	ChannelRolloutID         = "55555555-5555-4555-8555-555555555555"
	ChannelRolloutPercentage = 50
	RolloutInClientID        = "00000000-0000-4000-8000-0000000343bb"
	RolloutOutClientID       = "00000000-0000-4000-8000-000000122143"
)

// Test-only API key plaintexts (public fixtures, judge databases only).
const (
	ValidAPIKey    = "eoo_1111111111111111111111111111111111111111111111111111111111111111"
	RevokedAPIKey  = "eoo_2222222222222222222222222222222222222222222222222222222222222222"
	OtherAppAPIKey = "eoo_3333333333333333333333333333333333333333333333333333333333333333"
	WrongAPIKey    = "eoo_9999999999999999999999999999999999999999999999999999999999999999"
)

// Fixed seed clock. Every seeded row timestamp and object mtime derives
// from these instants, so two seeds are byte-identical on the wire.
var (
	SeedTime    = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	CheckedTime = SeedTime.Add(time.Minute)
	PreviewTime = SeedTime.Add(time.Hour)
)

// Update row ids follow GenerateUpdateTimestamp's shape (millis*10 +
// platform digit) at the fixed seed clock.
const (
	MainIOSUpdateID        int64 = 17672256000001
	MainAndroidUpdateID    int64 = 17672256000002
	PreviewIOSUpdateID     int64 = 17672256100001
	PreviewAndroidUpdateID int64 = 17672256100002
)

var updateUUIDs = map[int64]string{
	MainIOSUpdateID:        "11111111-1111-4111-8111-111111111111",
	MainAndroidUpdateID:    "22222222-2222-4222-8222-222222222222",
	PreviewIOSUpdateID:     "33333333-3333-4333-8333-333333333333",
	PreviewAndroidUpdateID: "44444444-4444-4444-8444-444444444444",
}

// ExpoConfigJSON is the fixed expoConfig.json every seeded update carries.
const ExpoConfigJSON = `{"name":"judge-app","slug":"judge-app","version":"1.0.0","runtimeVersion":"1.0.0","updates":{"url":"http://judge.invalid:3000/manifest","enabled":true},"ios":{"bundleIdentifier":"invalid.judge.app"},"android":{"package":"invalid.judge.app"}}`

// AssetContent is the fixed non-launch asset every seeded update carries.
var AssetContent = []byte("judge-asset-png-bytes\x89PNG\r\n")

// LaunchContent is the fixed bundle body for one seeded update.
func LaunchContent(branch string, platform types.Platform) []byte {
	return []byte(fmt.Sprintf("// judge bundle branch=%s platform=%s\n", branch, platform))
}

// BlobHash is the content-addressed hash spelling (base64url SHA-256).
func BlobHash(content []byte) string {
	sum := sha256.Sum256(content)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// ManifestKey is the md5-hex manifest cache key for a blob body.
func ManifestKey(content []byte) string {
	sum := md5.Sum(content)
	return hex.EncodeToString(sum[:])
}

// MetadataJSON renders the fixed metadata.json for one branch's updates.
// Both platforms are named because GetMetadata requires a bundle path, and
// the per-platform rows share the folder layout of a real publish.
func MetadataJSON(branch string) []byte {
	metadata := types.MetadataObject{
		Version: 0,
		Bundler: "metro",
		FileMetadata: types.FileMetadata{
			IOS: types.PlatformMetadata{
				Bundle: "bundles/ios-" + ManifestKey(LaunchContent(branch, types.PlatformIOS)) + ".js",
				Assets: []types.Asset{{Path: "assets/" + ManifestKey(AssetContent), Ext: "png"}},
			},
			Android: types.PlatformMetadata{
				Bundle: "bundles/android-" + ManifestKey(LaunchContent(branch, types.PlatformAndroid)) + ".js",
				Assets: []types.Asset{{Path: "assets/" + ManifestKey(AssetContent), Ext: "png"}},
			},
		},
	}
	raw, err := json.Marshal(metadata)
	if err != nil {
		panic(err)
	}
	return raw
}

// AssetMapping is the stored mapping a publish of the seeded content would
// have produced for one branch/platform.
func AssetMapping(branch string, platform types.Platform) *types.UpdateAssetMapping {
	launch := LaunchContent(branch, platform)
	metadata := MetadataJSON(branch)
	return &types.UpdateAssetMapping{
		LaunchAsset: types.ShapedAsset{
			Hash:          BlobHash(launch),
			Key:           ManifestKey(launch),
			FileExtension: ".bundle",
			ContentType:   "application/javascript",
		},
		Assets: []types.ShapedAsset{{
			Hash:          BlobHash(AssetContent),
			Key:           ManifestKey(AssetContent),
			FileExtension: ".png",
			ContentType:   "image/png",
		}},
		ConfigFiles: []types.ConfigFile{
			{Path: "metadata.json", Hash: BlobHash(metadata)},
			{Path: "expoConfig.json", Hash: BlobHash([]byte(ExpoConfigJSON))},
		},
	}
}

type signingFixture struct {
	Keys []struct {
		KeyID        string `json:"keyId"`
		PrivatePKCS1 string `json:"privatePkcs1Pem"`
		PublicSPKI   string `json:"publicSpkiPem"`
	} `json:"keys"`
}

func loadSigningFixture(path string) (map[string][2]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read signing fixture: %w", err)
	}
	var fixture signingFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		return nil, fmt.Errorf("parse signing fixture: %w", err)
	}
	keys := make(map[string][2]string, len(fixture.Keys))
	for _, key := range fixture.Keys {
		keys[key.KeyID] = [2]string{key.PublicSPKI, key.PrivatePKCS1}
	}
	for _, want := range []string{MainKeyID, SecondaryKeyID} {
		if _, ok := keys[want]; !ok {
			return nil, fmt.Errorf("signing fixture has no %q key", want)
		}
	}
	return keys, nil
}

// OpenPool connects to a judge database.
func OpenPool(ctx context.Context, dbURL string) (*pgxpool.Pool, error) {
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

// Engine wraps a pool the way wire.go's DB branch does.
func Engine(pool *pgxpool.Pool) *database.Engine {
	return &database.Engine{Queries: pgdb.New(pool), DB: pool}
}

// SeedSummary reports what Seed created, for orchestrator assertions.
type SeedSummary struct {
	AppID                    string           `json:"appId"`
	OtherAppID               string           `json:"otherAppId"`
	BranchIDs                map[string]int64 `json:"branchIds"`
	ChannelID                int64            `json:"channelId"`
	RolloutChannelID         int64            `json:"rolloutChannelId"`
	SurfBlockedChannelID     int64            `json:"surfBlockedChannelId"`
	ChannelRolloutID         string           `json:"channelRolloutId"`
	ChannelRolloutPercentage int              `json:"channelRolloutPercentage"`
	UpdateIDs                []int64          `json:"updateIds"`
	BlobHashes               []string         `json:"blobHashes"`
	BucketFiles              int              `json:"bucketFiles"`
}

// Seed migrates dbURL and writes the deterministic judge state into it and
// into bucketDir (created if needed; must be empty or absent). The caller
// provides ADMIN_EMAIL/ADMIN_PASSWORD (first-admin seed migration) and
// DB_KEYS_MASTER_KEY_B64 (signing-key sealing) in the environment, exactly
// as the server boot will see them.
func Seed(ctx context.Context, dbURL, expectDB, bucketDir, signingFixturePath string) (*SeedSummary, error) {
	keys, err := loadSigningFixture(signingFixturePath)
	if err != nil {
		return nil, err
	}
	if entries, err := os.ReadDir(bucketDir); err == nil && len(entries) > 0 {
		return nil, fmt.Errorf("bucket dir %s is not empty; refusing to seed over it", bucketDir)
	}
	// Identity before mutation: reject override parameters, require the
	// URL path to name the database the caller created, and prove the
	// connection actually lands there -- all before migrations write.
	if err := ValidateAdminURL(dbURL); err != nil {
		return nil, err
	}
	pathName, err := adminDatabaseName(dbURL)
	if err != nil {
		return nil, err
	}
	if expectDB != "" && pathName != expectDB {
		return nil, fmt.Errorf(
			"seed URL names database %q, caller created %q; refusing", pathName, expectDB)
	}
	probe, err := OpenPool(ctx, dbURL)
	if err != nil {
		return nil, err
	}
	identityErr := VerifyConnectedDatabase(ctx, probe, pathName)
	probe.Close()
	if identityErr != nil {
		return nil, identityErr
	}
	postgres.RunDBMigrations(dbURL)
	pool, err := OpenPool(ctx, dbURL)
	if err != nil {
		return nil, err
	}
	defer pool.Close()
	engine := Engine(pool)
	apps := repository.NewPostgresAppRepository(engine)
	branches := repository.NewPostgresBranchRepository(engine)
	channels := repository.NewPostgresChannelRepository(engine)
	rollouts := repository.NewPostgresRolloutRepository(engine)
	updates := repository.NewPostgresUpdateRepository(engine)
	auth := repository.NewPostgresAuthRepository(engine)

	seal := func(appID, keyID string) (config.KeysConfig, error) {
		pair := keys[keyID]
		return keyStore.SealKeyPair(appID, keyID, pair[0], pair[1])
	}
	mainKeys, err := seal(AppID, MainKeyID)
	if err != nil {
		return nil, fmt.Errorf("seal main key: %w", err)
	}
	secondaryKeys, err := seal(AppID, SecondaryKeyID)
	if err != nil {
		return nil, fmt.Errorf("seal secondary key: %w", err)
	}
	mode := string(config.KeysModeDatabase)
	if _, err := apps.InsertApp(ctx, repository.InsertAppParameters{
		ID: AppID, Name: "judge-app", KeysMode: &mode,
		SealedPublicKey: &mainKeys.SealedPublicKey, SealedPrivateKey: &mainKeys.SealedPrivateKey,
	}); err != nil {
		return nil, fmt.Errorf("insert app: %w", err)
	}
	if err := apps.AddSigningKey(ctx, AppID, SecondaryKeyID, config.SigningKey{
		Keys: secondaryKeys, CreatedAt: SeedTime.UnixMilli(),
	}); err != nil {
		return nil, fmt.Errorf("add secondary signing key: %w", err)
	}
	otherMainKeys, err := seal(OtherAppID, MainKeyID)
	if err != nil {
		return nil, fmt.Errorf("seal other app key: %w", err)
	}
	if _, err := apps.InsertApp(ctx, repository.InsertAppParameters{
		ID: OtherAppID, Name: "judge-other-app", KeysMode: &mode,
		SealedPublicKey: &otherMainKeys.SealedPublicKey, SealedPrivateKey: &otherMainKeys.SealedPrivateKey,
	}); err != nil {
		return nil, fmt.Errorf("insert other app: %w", err)
	}

	branchIDs := map[string]int64{}
	for _, name := range []string{BranchName, PreviewBranch} {
		id, err := branches.InsertBranch(ctx, AppID, name)
		if err != nil {
			return nil, fmt.Errorf("insert branch %s: %w", name, err)
		}
		branchIDs[name] = id
	}
	if _, err := branches.CreateRuntimeVersion(ctx, AppID, RuntimeVersion); err != nil {
		return nil, fmt.Errorf("create runtime version: %w", err)
	}
	mainBranchID := branchIDs[BranchName]
	channelID, err := channels.InsertChannel(ctx, AppID, &mainBranchID, ChannelName)
	if err != nil {
		return nil, fmt.Errorf("insert channel: %w", err)
	}
	if err := channels.SetBranchSurfing(ctx, AppID, ChannelName, types.BranchSurfing{
		Enabled: true, Pattern: "*",
	}); err != nil {
		return nil, fmt.Errorf("enable branch surfing: %w", err)
	}
	// Rollout and surf-blocked channels, both mapped to the main branch.
	// Surfing is disabled explicitly on both (not left to the column
	// default): on the rollout channel a surf request must not bypass the
	// percentage draw, and the surf-blocked channel is the refusal case.
	rolloutChannelID, err := channels.InsertChannel(ctx, AppID, &mainBranchID, RolloutChannelName)
	if err != nil {
		return nil, fmt.Errorf("insert rollout channel: %w", err)
	}
	surfBlockedChannelID, err := channels.InsertChannel(ctx, AppID, &mainBranchID, SurfBlockedChannelName)
	if err != nil {
		return nil, fmt.Errorf("insert surf-blocked channel: %w", err)
	}
	for _, name := range []string{RolloutChannelName, SurfBlockedChannelName} {
		if err := channels.SetBranchSurfing(ctx, AppID, name, types.BranchSurfing{
			Enabled: false, Pattern: "",
		}); err != nil {
			return nil, fmt.Errorf("disable branch surfing on %s: %w", name, err)
		}
	}
	rolloutRows, err := rollouts.CreateChannelRollout(ctx, ChannelRolloutID, AppID,
		RolloutChannelName, PreviewBranch, ChannelRolloutPercentage)
	if err != nil {
		return nil, fmt.Errorf("create channel rollout: %w", err)
	}
	if rolloutRows != 1 {
		return nil, fmt.Errorf("create channel rollout: %d rows, want 1", rolloutRows)
	}

	seeded := []seededUpdate{
		{BranchName, types.PlatformIOS, MainIOSUpdateID, SeedTime},
		{BranchName, types.PlatformAndroid, MainAndroidUpdateID, SeedTime},
		{PreviewBranch, types.PlatformIOS, PreviewIOSUpdateID, PreviewTime},
		{PreviewBranch, types.PlatformAndroid, PreviewAndroidUpdateID, PreviewTime},
	}
	summary := &SeedSummary{
		AppID: AppID, OtherAppID: OtherAppID, BranchIDs: branchIDs, ChannelID: channelID,
		RolloutChannelID: rolloutChannelID, SurfBlockedChannelID: surfBlockedChannelID,
		ChannelRolloutID: ChannelRolloutID, ChannelRolloutPercentage: ChannelRolloutPercentage,
	}
	blobContents := map[string][]byte{}
	blobTypes := map[string]string{}
	for _, update := range seeded {
		uuid := updateUUIDs[update.id]
		mapping := AssetMapping(update.branch, update.platform)
		inserted, err := updates.ImportUpdate(ctx, repository.ImportUpdateParams{
			AppId: AppID, UpdateId: update.id, BranchName: update.branch,
			RuntimeVersion: RuntimeVersion, UpdateType: types.NormalUpdate,
			Platform: update.platform, CommitHash: "judgecommit" + fmt.Sprint(update.id),
			Message: "judge seed update", CreatedAt: update.createdAt,
			CheckedAt: update.createdAt.Add(time.Minute), UpdateUUID: &uuid,
			AssetMapping: mapping,
		})
		if err != nil {
			return nil, fmt.Errorf("import update %d: %w", update.id, err)
		}
		if !inserted {
			return nil, fmt.Errorf("update %d already existed; seed database was not fresh", update.id)
		}
		summary.UpdateIDs = append(summary.UpdateIDs, update.id)
		launch := LaunchContent(update.branch, update.platform)
		blobContents[BlobHash(launch)] = launch
		blobTypes[BlobHash(launch)] = "application/javascript"
		blobContents[BlobHash(AssetContent)] = AssetContent
		blobTypes[BlobHash(AssetContent)] = "image/png"
	}
	for hash, content := range blobContents {
		if _, err := pool.Exec(ctx,
			`INSERT INTO blobs (app_id, hash, size, content_type, created_at) VALUES ($1,$2,$3,$4,$5)`,
			AppID, hash, len(content), blobTypes[hash], SeedTime); err != nil {
			return nil, fmt.Errorf("insert blob row %s: %w", hash, err)
		}
		summary.BlobHashes = append(summary.BlobHashes, hash)
	}
	sort.Strings(summary.BlobHashes)

	for _, key := range []struct {
		appID, name, plaintext string
		revoked                bool
	}{
		{AppID, "judge-valid", ValidAPIKey, false},
		{AppID, "judge-revoked", RevokedAPIKey, true},
		{OtherAppID, "judge-other-app", OtherAppAPIKey, false},
	} {
		hashed, err := crypto.HashPlaintextAPIKey(key.plaintext)
		if err != nil {
			return nil, err
		}
		hint := fmt.Sprintf("%s*******%s", crypto.PrefixActive, key.plaintext[len(key.plaintext)-4:])
		id, err := auth.InsertApiKey(ctx, key.appID, key.name, hint, hashed)
		if err != nil {
			return nil, fmt.Errorf("insert api key %s: %w", key.name, err)
		}
		if key.revoked {
			if _, err := pool.Exec(ctx, `UPDATE api_keys SET revoked_at=$1 WHERE id=$2`, SeedTime, id); err != nil {
				return nil, err
			}
		}
	}

	// Pin every seeded row timestamp to the seed clock. Insert paths stamp
	// CURRENT_TIMESTAMP; without this the two sides would differ in rows
	// the wire can surface (branch list lastUpdateAt comes from updates,
	// already fixed, but snapshot comparison wants the whole row set).
	// Scoped to the judge apps only: seeding must never rewrite rows it
	// does not own, even in a database it created.
	for _, stmt := range []string{
		`UPDATE apps SET created_at=$1, updated_at=$1 WHERE id IN ($2,$3)`,
		`UPDATE branches SET created_at=$1 WHERE app_id IN ($2,$3)`,
		`UPDATE channels SET created_at=$1 WHERE app_id IN ($2,$3)`,
		`UPDATE runtime_versions SET created_at=$1, updated_at=$1 WHERE app_id IN ($2,$3)`,
		`UPDATE api_keys SET created_at=$1 WHERE app_id IN ($2,$3)`,
	} {
		if _, err := pool.Exec(ctx, stmt, SeedTime, AppID, OtherAppID); err != nil {
			return nil, fmt.Errorf("pin timestamps (%s): %w", stmt, err)
		}
	}
	if _, err := pool.Exec(ctx,
		`UPDATE channel_rollouts SET created_at=$1, updated_at=$1 WHERE channel_id=$2`,
		SeedTime, rolloutChannelID); err != nil {
		return nil, fmt.Errorf("pin channel rollout timestamps: %w", err)
	}

	files, err := writeBucket(bucketDir, seeded, blobContents)
	if err != nil {
		return nil, err
	}
	summary.BucketFiles = files
	return summary, nil
}

type seededUpdate struct {
	branch    string
	platform  types.Platform
	id        int64
	createdAt time.Time
}

func writeBucket(bucketDir string, seeded []seededUpdate, blobContents map[string][]byte) (int, error) {
	count := 0
	write := func(rel string, content []byte, mtime time.Time) error {
		path := filepath.Join(bucketDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(path, content, 0o644); err != nil {
			return err
		}
		if err := os.Chtimes(path, mtime, mtime); err != nil {
			return err
		}
		count++
		return nil
	}
	// Current-layout bucket markers: the fixed instance id the server would
	// otherwise mint randomly, and the applied bucket-migration ledger, so
	// boot is a no-op and both sides stay byte-identical.
	if err := write(".instanceid", []byte(InstanceID+"\n"), SeedTime); err != nil {
		return 0, err
	}
	if err := write(".migrationhistory",
		[]byte("20250417_persist_uuid\n20260422_v2_scope_data_under_appid\n"), SeedTime); err != nil {
		return 0, err
	}
	for hash, content := range blobContents {
		if err := write(AppID+"/cas/"+hash, content, SeedTime); err != nil {
			return 0, err
		}
	}
	for _, update := range seeded {
		prefix := fmt.Sprintf("%s/%s/%s/%d/", AppID, update.branch, RuntimeVersion, update.id)
		if err := write(prefix+"metadata.json", MetadataJSON(update.branch), update.createdAt); err != nil {
			return 0, err
		}
		if err := write(prefix+"expoConfig.json", []byte(ExpoConfigJSON), update.createdAt); err != nil {
			return 0, err
		}
	}
	return count, nil
}

// ---------------------------------------------------------------------------
// Snapshots

// DBSnapshot is table name -> canonical rows (each row a JSON object).
// Volatile-by-design columns are NOT normalized here: callers comparing two
// seeds normalize explicitly (see NormalizeSeedSnapshot), callers comparing
// before/after on one database want the raw truth.
type DBSnapshot map[string][]map[string]any

// SnapshotTables lists every public table except migration bookkeeping.
func SnapshotTables(ctx context.Context, pool *pgxpool.Pool) ([]string, error) {
	rows, err := pool.Query(ctx,
		`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'goose_db_version' ORDER BY tablename`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		tables = append(tables, name)
	}
	return tables, rows.Err()
}

// SnapshotDB captures every public table's rows in canonical order.
func SnapshotDB(ctx context.Context, pool *pgxpool.Pool) (DBSnapshot, error) {
	tables, err := SnapshotTables(ctx, pool)
	if err != nil {
		return nil, err
	}
	snapshot := DBSnapshot{}
	for _, table := range tables {
		var raw []byte
		// Table names come from pg_tables, never from caller input.
		query := fmt.Sprintf(
			`SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]'::jsonb) FROM (SELECT * FROM %q) x`,
			table)
		if err := pool.QueryRow(ctx, query).Scan(&raw); err != nil {
			return nil, fmt.Errorf("snapshot table %s: %w", table, err)
		}
		var tableRows []map[string]any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decoder.Decode(&tableRows); err != nil {
			return nil, err
		}
		for _, row := range tableRows {
			for key, value := range row {
				row[key] = exactNumbers(value)
			}
		}
		if tableRows == nil {
			tableRows = []map[string]any{}
		}
		snapshot[table] = tableRows
	}
	return snapshot, nil
}

// exactNumbers rewrites JSON numbers that a float64 (and therefore the JS
// orchestrator's JSON.parse) cannot represent exactly into a tagged string
// form, so a one-unit change in a >2^53 integer stays visible across the
// Go -> JSON -> JS snapshot path instead of rounding away.
func exactNumbers(value any) any {
	switch typed := value.(type) {
	case json.Number:
		if integer, err := strconv.ParseInt(typed.String(), 10, 64); err == nil {
			if integer > 1<<53-1 || integer < -(1<<53-1) {
				return map[string]any{"$int64": typed.String()}
			}
			return integer
		}
		if unsigned, err := strconv.ParseUint(typed.String(), 10, 64); err == nil {
			if unsigned > 1<<53-1 {
				return map[string]any{"$uint64": typed.String()}
			}
			return unsigned
		}
		// Arbitrary-precision decimals (numeric columns) must not round
		// through float64: 1.00000000000000001 and 1.0 are different
		// stored values. Keep the exact decimal text, tagged. A JSON
		// number that IS exactly representable as float64 AND round-trips
		// through the shortest float spelling stays numeric, so ordinary
		// float columns compare as numbers.
		if float, err := typed.Float64(); err == nil &&
			strconv.FormatFloat(float, 'g', -1, 64) == typed.String() {
			return float
		}
		return map[string]any{"$number": typed.String()}
	case map[string]any:
		for key, item := range typed {
			typed[key] = exactNumbers(item)
		}
		// A stored JSON object that itself looks like a tagged number
		// ({"$int64": "5"}) must not collide with the tag this function
		// mints for the number 5. Escape it one level.
		if len(typed) == 1 {
			for _, tag := range []string{"$int64", "$uint64", "$number"} {
				if value, ok := typed[tag].(string); ok {
					return map[string]any{"$object": map[string]any{tag: value}}
				}
			}
		}
		return typed
	case []any:
		for i, item := range typed {
			typed[i] = exactNumbers(item)
		}
		return typed
	default:
		return value
	}
}

// NormalizeSeedSnapshot returns a copy with seed-volatile values replaced
// by shape-checked markers -- and nothing else:
//
//   - Sealed signing keys (AES-GCM, random nonce) are replaced by the
//     SHA-256 of the DECRYPTED PEM, so two seeds match only if the keys
//     they actually hold are identical; a sealed blob that does not
//     decrypt under the judge master key is an error, not a marker.
//   - The first-admin user's random UUID, salted password hash and
//     timestamps are replaced only when they have the expected shape
//     (UUID / bcrypt / RFC3339); anything else is left verbatim so it
//     diffs. Email, admin flag, enabled flag and session version are
//     compared exactly.
//   - The server-instance row a boot creates: identity/timestamp fields
//     get the same shape-checked treatment.
//
// Every other value in every table is compared byte for byte.
func NormalizeSeedSnapshot(snapshot DBSnapshot) (DBSnapshot, error) {
	out := DBSnapshot{}
	for table, rows := range snapshot {
		copied := make([]map[string]any, len(rows))
		for i, row := range rows {
			next := map[string]any{}
			for key, value := range row {
				next[key] = value
			}
			switch table {
			case "apps":
				if err := normalizeAppRow(next); err != nil {
					return nil, err
				}
			case "users":
				// Only the first-admin row the seed migration creates is
				// volatile, and only in the fields that migration mints
				// randomly. Masking every user's password hash by shape
				// would let a different valid hash (a different admin
				// password) compare equal; any other user row compares
				// byte for byte, and the admin row's hash is verified
				// against the judge password before it is masked.
				if isSeedAdminRow(next) {
					if err := verifySeedAdminPassword(next); err != nil {
						return nil, err
					}
					normalizeVolatile(next, "id", isUUIDShape, "<uuid>")
					next["password_hash"] = "<bcrypt:verified>"
					normalizeVolatile(next, "created_at", isTimestampShape, "<timestamp>")
					normalizeVolatile(next, "updated_at", isTimestampShape, "<timestamp>")
					normalizeVolatile(next, "last_connected_at", isTimestampShape, "<timestamp>")
				}
			case "river_leader", "river_migration", "river_queue", "river_job", "river_notification":
				// Job-queue bookkeeping a boot creates: election and
				// migration timestamps and the leader identity (hostname +
				// boot instant) are volatile; names, versions, lines,
				// metadata and pause state compare exactly.
				for _, col := range []string{"created_at", "updated_at", "elected_at", "expires_at", "paused_at", "scheduled_at", "attempted_at", "finalized_at"} {
					normalizeVolatile(next, col, isTimestampShape, "<timestamp>")
				}
				normalizeVolatile(next, "leader_id", isLeaderIDShape, "<leader>")
			case "server_instance":
				for _, col := range []string{"id", "instance_id"} {
					normalizeVolatile(next, col, isUUIDShape, "<uuid>")
				}
				for _, col := range []string{"created_at", "updated_at", "last_seen_at", "heartbeat_at"} {
					normalizeVolatile(next, col, isTimestampShape, "<timestamp>")
				}
			}
			copied[i] = next
		}
		out[table] = copied
	}
	return out, nil
}

// normalizeAppRow replaces each sealed key in an apps row with the digest
// of its decrypted PEM, reading through the production keyStore path.
func normalizeAppRow(row map[string]any) error {
	appID, _ := row["id"].(string)
	app := config.AppConfig{Id: appID}
	if sealed, ok := row["sealed_public_key"].(string); ok && sealed != "" {
		app.Keys.Mode = config.KeysModeDatabase
		app.Keys.SealedPublicKey = sealed
	}
	if sealed, ok := row["sealed_private_key"].(string); ok && sealed != "" {
		app.Keys.Mode = config.KeysModeDatabase
		app.Keys.SealedPrivateKey = sealed
	}
	if app.Keys.SealedPublicKey != "" {
		digest, err := sealedDigest(app, config.MainSigningKeyID, true)
		if err != nil {
			return fmt.Errorf("app %s main public key: %w", appID, err)
		}
		row["sealed_public_key"] = digest
	}
	if app.Keys.SealedPrivateKey != "" {
		digest, err := sealedDigest(app, config.MainSigningKeyID, false)
		if err != nil {
			return fmt.Errorf("app %s main private key: %w", appID, err)
		}
		row["sealed_private_key"] = digest
	}
	additional, _ := row["additional_signing_keys"].(map[string]any)
	for keyID, entry := range additional {
		entryMap, _ := entry.(map[string]any)
		inner, _ := entryMap["keys"].(map[string]any)
		if inner == nil {
			continue
		}
		keyApp := config.AppConfig{Id: appID, AdditionalSigningKeys: config.SigningKeys{}}
		keys := config.KeysConfig{Mode: config.KeysModeDatabase}
		if sealed, ok := inner["sealedPublicKey"].(string); ok {
			keys.SealedPublicKey = sealed
		}
		if sealed, ok := inner["sealedPrivateKey"].(string); ok {
			keys.SealedPrivateKey = sealed
		}
		keyApp.AdditionalSigningKeys[keyID] = config.SigningKey{Keys: keys}
		if keys.SealedPublicKey != "" {
			digest, err := sealedDigest(keyApp, keyID, true)
			if err != nil {
				return fmt.Errorf("app %s key %s public: %w", appID, keyID, err)
			}
			inner["sealedPublicKey"] = digest
		}
		if keys.SealedPrivateKey != "" {
			digest, err := sealedDigest(keyApp, keyID, false)
			if err != nil {
				return fmt.Errorf("app %s key %s private: %w", appID, keyID, err)
			}
			inner["sealedPrivateKey"] = digest
		}
	}
	return nil
}

func sealedDigest(app config.AppConfig, keyID string, public bool) (string, error) {
	var pem string
	var err error
	if public {
		pem, err = keyStore.ReadPublicKey(app, keyID, keyStore.ReadSecret)
	} else {
		pem, err = keyStore.ReadPrivateKey(app, keyID, keyStore.ReadSecret)
	}
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(pem))
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func normalizeVolatile(row map[string]any, col string, shape func(string) bool, marker string) {
	value, ok := row[col].(string)
	if ok && shape(value) {
		row[col] = marker
	}
}

func isUUIDShape(value string) bool {
	if len(value) != 36 {
		return false
	}
	for i, r := range value {
		switch i {
		case 8, 13, 18, 23:
			if r != '-' {
				return false
			}
		default:
			if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f' || r >= 'A' && r <= 'F') {
				return false
			}
		}
	}
	return true
}

func isBcryptShape(value string) bool {
	return len(value) == 60 &&
		(strings.HasPrefix(value, "$2a$") || strings.HasPrefix(value, "$2b$") ||
			strings.HasPrefix(value, "$2y$"))
}

// isSeedAdminRow identifies the one users row the first-admin seed
// migration creates: the ADMIN_EMAIL account with the admin flag. Every
// other user row is compared exactly.
func isSeedAdminRow(row map[string]any) bool {
	email, _ := row["email"].(string)
	adminEmail := os.Getenv("ADMIN_EMAIL")
	if adminEmail == "" {
		adminEmail = "judge-admin@example.com"
	}
	isAdmin, _ := row["is_admin"].(bool)
	return isAdmin && strings.EqualFold(email, adminEmail)
}

// verifySeedAdminPassword proves the seeded admin's stored hash is a
// bcrypt of the judge admin password before normalization masks it: a
// different valid bcrypt hash (different password) is an error, not a
// marker.
func verifySeedAdminPassword(row map[string]any) error {
	hash, _ := row["password_hash"].(string)
	if !isBcryptShape(hash) {
		return fmt.Errorf("seed admin password_hash is not a bcrypt hash: %q", hash)
	}
	password := os.Getenv("ADMIN_PASSWORD")
	if password == "" {
		password = "Judge-Admin-Password-1!"
	}
	if !crypto.VerifyPassword(hash, password) {
		return fmt.Errorf("seed admin password_hash does not verify against the judge admin password")
	}
	return nil
}

// isLeaderIDShape matches "<hostname>_<boot timestamp>_<digits>" leader
// identities. The timestamp is located by scanning candidate "_20"
// separators left to right and requiring the WHOLE suffix to parse: a
// LastIndex search picks the minute/second "20" inside the timestamp
// itself (e.g. ...T15_20_05) and then fails or mis-slices.
func isLeaderIDShape(value string) bool {
	for at := 1; at+1+19 <= len(value); at++ {
		if value[at] != '_' || !strings.HasPrefix(value[at+1:], "20") {
			continue
		}
		stamp := value[at+1:]
		if _, err := time.Parse("2006_01_02T15_04_05", stamp[:19]); err != nil {
			continue
		}
		rest := stamp[19:]
		if len(rest) < 2 || rest[0] != '_' {
			continue
		}
		digits := true
		for _, r := range rest[1:] {
			if r < '0' || r > '9' {
				digits = false
				break
			}
		}
		if digits {
			return true
		}
	}
	return false
}

func isTimestampShape(value string) bool {
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

// BucketSnapshot is relative path -> content digest and size. Mtimes are
// included because manifest createdAt derives from metadata.json's mtime:
// a sequence that rewrites an object with identical bytes still changed
// observable state.
type BucketSnapshot map[string]BucketObject

type BucketObject struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	// Decimal string, not a JSON number: nanosecond epochs exceed 2^53,
	// so a numeric spelling would round in the JS orchestrator and a
	// one-nanosecond change would vanish.
	MtimeNs string `json:"mtimeNs"`
}

// SnapshotBucket walks a local bucket directory.
func SnapshotBucket(bucketDir string) (BucketSnapshot, error) {
	snapshot := BucketSnapshot{}
	err := filepath.WalkDir(bucketDir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(bucketDir, path)
		if err != nil {
			return err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		sum := sha256.Sum256(content)
		snapshot[filepath.ToSlash(rel)] = BucketObject{
			Size:    int64(len(content)),
			SHA256:  hex.EncodeToString(sum[:]),
			MtimeNs: strconv.FormatInt(info.ModTime().UnixNano(), 10),
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return snapshot, nil
}

// DiffBucketSnapshots describes object-level differences.
func DiffBucketSnapshots(before, after BucketSnapshot) []string {
	var diffs []string
	paths := map[string]bool{}
	for path := range before {
		paths[path] = true
	}
	for path := range after {
		paths[path] = true
	}
	names := make([]string, 0, len(paths))
	for path := range paths {
		names = append(names, path)
	}
	sort.Strings(names)
	for _, path := range names {
		b, inBefore := before[path]
		a, inAfter := after[path]
		switch {
		case inBefore && !inAfter:
			diffs = append(diffs, "object deleted: "+path)
		case !inBefore && inAfter:
			diffs = append(diffs, "object created: "+path)
		case b != a:
			diffs = append(diffs, fmt.Sprintf("object changed: %s (%+v -> %+v)", path, b, a))
		}
	}
	return diffs
}

// ValidateAdminURL rejects admin URLs whose query string can redirect
// the connection to a different database than the path names. pgx
// applies query settings after the path, so ?dbname=other (or
// ?database=other) would create the disposable database in one place
// while migrations/seed writes land in another. The judge never needs
// those parameters; ambiguity is refused, not resolved.
func ValidateAdminURL(adminURL string) error {
	parsed, err := url.Parse(adminURL)
	if err != nil {
		return fmt.Errorf("parse admin URL: %w", err)
	}
	if parsed.Scheme != "postgres" && parsed.Scheme != "postgresql" {
		return fmt.Errorf("admin URL scheme %q is not postgres", parsed.Scheme)
	}
	for key := range parsed.Query() {
		if strings.EqualFold(key, "dbname") || strings.EqualFold(key, "database") {
			return fmt.Errorf(
				"admin URL carries a %s query parameter, which would override the path database; refusing ambiguous target", key)
		}
	}
	return nil
}

// DatabaseURLFor derives the connection URL for database name from a
// validated admin URL (path replaced, query preserved minus the
// rejected override parameters).
func DatabaseURLFor(adminURL, name string) (string, error) {
	if err := ValidateAdminURL(adminURL); err != nil {
		return "", err
	}
	if !validDBName(name) {
		return "", fmt.Errorf("invalid database name %q", name)
	}
	parsed, err := url.Parse(adminURL)
	if err != nil {
		return "", err
	}
	parsed.Path = "/" + name
	return parsed.String(), nil
}

// VerifyConnectedDatabase proves a pool is actually connected to the
// named database (current_database()), not merely configured for it.
// Callers check this before mutating, so a redirected connection fails
// before any write.
func VerifyConnectedDatabase(ctx context.Context, pool *pgxpool.Pool, name string) error {
	var current string
	if err := pool.QueryRow(ctx, `SELECT current_database()`).Scan(&current); err != nil {
		return fmt.Errorf("read connected database identity: %w", err)
	}
	if current != name {
		return fmt.Errorf(
			"connected database is %q, expected %q; refusing to mutate a redirected target",
			current, name)
	}
	return nil
}

// ownedMarkerPrefix prefixes the database comment that records ownership.
const ownedMarkerPrefix = "xprem-judge-owned:"

// CreateOwnedDatabase creates the named database exclusively -- it fails
// if the database already exists, whoever created it -- and stamps it
// with a random ownership token in its database comment. The returned
// token is the only credential DropOwnedDatabase accepts. The admin
// connection's own database identity is verified before the CREATE, so
// a redirected admin URL cannot create (or later drop) elsewhere.
func CreateOwnedDatabase(ctx context.Context, adminURL, name string) (string, error) {
	if err := ValidateAdminURL(adminURL); err != nil {
		return "", err
	}
	if !validDBName(name) {
		return "", fmt.Errorf("invalid database name %q", name)
	}
	adminName, err := adminDatabaseName(adminURL)
	if err != nil {
		return "", err
	}
	pool, err := OpenPool(ctx, adminURL)
	if err != nil {
		return "", err
	}
	defer pool.Close()
	if err := VerifyConnectedDatabase(ctx, pool, adminName); err != nil {
		return "", err
	}
	if _, err := pool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %q`, name)); err != nil {
		return "", fmt.Errorf("create owned database %s (refusing to reuse an existing one): %w", name, err)
	}
	tokenBytes := make([]byte, 16)
	if _, err := rand.Read(tokenBytes); err != nil {
		return "", err
	}
	token := hex.EncodeToString(tokenBytes)
	// COMMENT takes no bind parameters; the token is hex we just minted.
	if _, err := pool.Exec(ctx,
		fmt.Sprintf(`COMMENT ON DATABASE %q IS '%s%s'`, name, ownedMarkerPrefix, token)); err != nil {
		return "", fmt.Errorf("stamp ownership on %s: %w", name, err)
	}
	// Prove the derived per-database URL really lands in the database
	// just created before any caller seeds into it.
	derived, err := DatabaseURLFor(adminURL, name)
	if err != nil {
		return "", err
	}
	probe, err := OpenPool(ctx, derived)
	if err != nil {
		return "", fmt.Errorf("connect to created database %s: %w", name, err)
	}
	defer probe.Close()
	if err := VerifyConnectedDatabase(ctx, probe, name); err != nil {
		return "", err
	}
	return token, nil
}

// DropOwnedDatabase drops the named database only when its ownership
// comment carries exactly the token CreateOwnedDatabase returned for it,
// re-read immediately before the destructive statements. A database
// created by anyone else -- or replaced under an owned name since
// creation -- is refused, never terminated or dropped.
func DropOwnedDatabase(ctx context.Context, adminURL, name, token string) error {
	if err := ValidateAdminURL(adminURL); err != nil {
		return err
	}
	if !validDBName(name) {
		return fmt.Errorf("invalid database name %q", name)
	}
	if token == "" {
		return fmt.Errorf("refusing to drop %s without an ownership token", name)
	}
	adminName, err := adminDatabaseName(adminURL)
	if err != nil {
		return err
	}
	pool, err := OpenPool(ctx, adminURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := VerifyConnectedDatabase(ctx, pool, adminName); err != nil {
		return err
	}
	verifyOwnership := func() error {
		var comment *string
		if err := pool.QueryRow(ctx,
			`SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname=$1`,
			name).Scan(&comment); err != nil {
			return fmt.Errorf("read ownership of %s: %w", name, err)
		}
		if comment == nil || *comment != ownedMarkerPrefix+token {
			return fmt.Errorf("refusing to drop %s: ownership token does not match", name)
		}
		return nil
	}
	if err := verifyOwnership(); err != nil {
		return err
	}
	if _, err := pool.Exec(ctx,
		`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
		name); err != nil {
		return err
	}
	// Revalidate after terminating backends, immediately before DROP: the
	// database under this name must still be the one we own.
	if err := verifyOwnership(); err != nil {
		return err
	}
	_, err = pool.Exec(ctx, fmt.Sprintf(`DROP DATABASE %q`, name))
	return err
}

// adminDatabaseName is the maintenance database an admin URL names in
// its path (the identity VerifyConnectedDatabase checks against).
func adminDatabaseName(adminURL string) (string, error) {
	parsed, err := url.Parse(adminURL)
	if err != nil {
		return "", fmt.Errorf("parse admin URL: %w", err)
	}
	name := strings.TrimPrefix(parsed.Path, "/")
	if name == "" || strings.Contains(name, "/") {
		return "", fmt.Errorf("admin URL must name a maintenance database in its path")
	}
	return name, nil
}

func validDBName(name string) bool {
	if name == "" || len(name) > 63 {
		return false
	}
	for _, r := range name {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_') {
			return false
		}
	}
	return !strings.HasPrefix(name, "pg_")
}
