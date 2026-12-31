import assert from "node:assert/strict";
import { test } from "node:test";
import { bucket, inBucket, updateSalt } from "./bucketing.ts";

function float64Bits(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value, false);
  return view.getBigUint64(0, false).toString(16).padStart(16, "0");
}

// Golden vectors generated from the Go original (internal/rollout/bucketing.go)
// at base 9a595c6: [clientId, salt, float64 bits hex]. Regenerate with a
// throwaway Go test printing math.Float64bits(Bucket(id, salt)).
const goldenVectors: [string, string, string][] = [
  ["device-0000", "", "3fdc9be02b6e9bd2"],
  ["device-0000", "any-salt", "3fe6184628abc947"],
  ["device-0000", "update:app-1:main:1.0.0:update-9", "3fd26216884533c1"],
  ["device-0000", "salt:with:colons", "3fdb21496e0f183d"],
  ["device-0000", "소금", "3fefe1f7b9f1b519"],
  ["device-0001", "", "3fef07e57521f490"],
  ["device-0001", "any-salt", "3fcbba7ae778d1bc"],
  ["device-0001", "update:app-1:main:1.0.0:update-9", "3feb98a1ac640247"],
  ["device-0001", "salt:with:colons", "3fd7d19f21c04105"],
  ["device-0001", "소금", "3fe38bcb75cfc527"],
  ["device-0002", "", "3fe88842593683c5"],
  ["device-0002", "any-salt", "3fa79903cf6b3bcc"],
  ["device-0002", "update:app-1:main:1.0.0:update-9", "3fec64f4905e7348"],
  ["device-0002", "salt:with:colons", "3fcd53d62176a561"],
  ["device-0002", "소금", "3fb8a3cff57979ab"],
  ["device-0003", "", "3fe4226b6ad7e716"],
  ["device-0003", "any-salt", "3fd5efcccb3ae04e"],
  ["device-0003", "update:app-1:main:1.0.0:update-9", "3fe2f1f2b6c149fb"],
  ["device-0003", "salt:with:colons", "3fdbf1a4f942a1c7"],
  ["device-0003", "소금", "3fd1e33a50912b98"],
  ["device-0004", "", "3fef9c6320fd5e64"],
  ["device-0004", "any-salt", "3fe3940b07fa3c56"],
  ["device-0004", "update:app-1:main:1.0.0:update-9", "3fc78ffae887994a"],
  ["device-0004", "salt:with:colons", "3feb34398c2b1b51"],
  ["device-0004", "소금", "3fcdd6d4a5a77dc1"],
  ["device-0005", "", "3fe386ba8f5e6080"],
  ["device-0005", "any-salt", "3fe6845d7b57655c"],
  ["device-0005", "update:app-1:main:1.0.0:update-9", "3fe3a6f8726ef9ce"],
  ["device-0005", "salt:with:colons", "3fb6b82454b028c5"],
  ["device-0005", "소금", "3fdab6eac35a2c63"],
  ["device-0006", "", "3feac546de7b0898"],
  ["device-0006", "any-salt", "3fd645f2aeef3b49"],
  ["device-0006", "update:app-1:main:1.0.0:update-9", "3fe3dbd6cc440b51"],
  ["device-0006", "salt:with:colons", "3fcbad9a7704ed25"],
  ["device-0006", "소금", "3fe18193d050d278"],
  ["device-0007", "", "3fed5b2867a52492"],
  ["device-0007", "any-salt", "3fe1eca37ce4b02e"],
  ["device-0007", "update:app-1:main:1.0.0:update-9", "3fe9e3c1605f019e"],
  ["device-0007", "salt:with:colons", "3fcc5fd1d91ba3ec"],
  ["device-0007", "소금", "3fe18e5bcb65fc23"],
  ["device-0008", "", "3fa11fcaa21e13b5"],
  ["device-0008", "any-salt", "3fe78c275ad0693c"],
  ["device-0008", "update:app-1:main:1.0.0:update-9", "3feab3d0252cb020"],
  ["device-0008", "salt:with:colons", "3fedc76136496af4"],
  ["device-0008", "소금", "3fdd682cfb2a4cc9"],
  ["device-0009", "", "3fc9e9755b487629"],
  ["device-0009", "any-salt", "3fbc50154da28a58"],
  ["device-0009", "update:app-1:main:1.0.0:update-9", "3fde1280aebc925c"],
  ["device-0009", "salt:with:colons", "3fe46e292f2dc1d3"],
  ["device-0009", "소금", "3fec21c66578e811"],
  ["device-0010", "", "3fd1ac79ace3e31e"],
  ["device-0010", "any-salt", "3fd5dfd03ccd0cf3"],
  ["device-0010", "update:app-1:main:1.0.0:update-9", "3fe8ae126ad54470"],
  ["device-0010", "salt:with:colons", "3fd14e2e8591fdb2"],
  ["device-0010", "소금", "3fd8a817238bc3fd"],
  ["device-0011", "", "3fc4ad05d8fc732b"],
  ["device-0011", "any-salt", "3fe24fb06e266203"],
  ["device-0011", "update:app-1:main:1.0.0:update-9", "3fed917a16122c5a"],
  ["device-0011", "salt:with:colons", "3fe00a117fc6508b"],
  ["device-0011", "소금", "3f80885d0bda8afb"],
  ["device-0012", "", "3fea15c5f65dfdc7"],
  ["device-0012", "any-salt", "3fe4563fccacb02b"],
  ["device-0012", "update:app-1:main:1.0.0:update-9", "3fe6ba9bbfb3e527"],
  ["device-0012", "salt:with:colons", "3feed87e01d33f66"],
  ["device-0012", "소금", "3fd435bffe707576"],
  ["device-0013", "", "3fd4d22f51c76416"],
  ["device-0013", "any-salt", "3fdad4208017ed47"],
  ["device-0013", "update:app-1:main:1.0.0:update-9", "3fd6adef2610aad4"],
  ["device-0013", "salt:with:colons", "3fe97867f78da07e"],
  ["device-0013", "소금", "3fe45fda209ddc23"],
  ["device-0014", "", "3fee562a8510db74"],
  ["device-0014", "any-salt", "3fe15dbcd8205661"],
  ["device-0014", "update:app-1:main:1.0.0:update-9", "3fea69ef75aecfd1"],
  ["device-0014", "salt:with:colons", "3fb0c0dfe0e9be5f"],
  ["device-0014", "소금", "3fdf40a687ac51d7"],
  ["device-0015", "", "3feb89ea79108d83"],
  ["device-0015", "any-salt", "3fe3c521c9a098c9"],
  ["device-0015", "update:app-1:main:1.0.0:update-9", "3fe3f32842585753"],
  ["device-0015", "salt:with:colons", "3faadadb2dd76844"],
  ["device-0015", "소금", "3fc4093208d2a3c4"],
  ["device-0016", "", "3fe8f95bb9a2aee5"],
  ["device-0016", "any-salt", "3fe9bd3cce5f72ca"],
  ["device-0016", "update:app-1:main:1.0.0:update-9", "3fe16763543d94e4"],
  ["device-0016", "salt:with:colons", "3fa3474d495f2040"],
  ["device-0016", "소금", "3fefac901a0e2b89"],
  ["device-0017", "", "3fe576e885dd89a3"],
  ["device-0017", "any-salt", "3fdc5001250bab8a"],
  ["device-0017", "update:app-1:main:1.0.0:update-9", "3fc5b86544032436"],
  ["device-0017", "salt:with:colons", "3fa609a4eb8c8fdb"],
  ["device-0017", "소금", "3fd79b4842599760"],
  ["device-0018", "", "3fcbcd6e74f709b6"],
  ["device-0018", "any-salt", "3fdd08fb334ba219"],
  ["device-0018", "update:app-1:main:1.0.0:update-9", "3feef7c58695792b"],
  ["device-0018", "salt:with:colons", "3fefb42da2e5d763"],
  ["device-0018", "소금", "3fc5e409b970f8ab"],
  ["device-0019", "", "3fed9b07bc74b705"],
  ["device-0019", "any-salt", "3fe883d063d1e652"],
  ["device-0019", "update:app-1:main:1.0.0:update-9", "3fe2988782ed87be"],
  ["device-0019", "salt:with:colons", "3fe80a017ef44f5d"],
  ["device-0019", "소금", "3fd7b23fd81cad1f"],
  ["device-0020", "", "3fbd2ab77a4d13fc"],
  ["device-0020", "any-salt", "3fda443b39f2d981"],
  ["device-0020", "update:app-1:main:1.0.0:update-9", "3fea0f662a549c27"],
  ["device-0020", "salt:with:colons", "3fcd3ed4efd7bc5b"],
  ["device-0020", "소금", "3fe0deb1b9642003"],
  ["device-0021", "", "3fea59080adb1d8e"],
  ["device-0021", "any-salt", "3fcaf6ad14d5d772"],
  ["device-0021", "update:app-1:main:1.0.0:update-9", "3fe9dd302e9e3b1d"],
  ["device-0021", "salt:with:colons", "3fd08305b0b75377"],
  ["device-0021", "소금", "3fbaf960a345ceba"],
  ["device-0022", "", "3fd1a9d1a76971d7"],
  ["device-0022", "any-salt", "3feea8499ee6020e"],
  ["device-0022", "update:app-1:main:1.0.0:update-9", "3fe3fe1228b1accd"],
  ["device-0022", "salt:with:colons", "3feb0384a09f51e9"],
  ["device-0022", "소금", "3fc9052c0a5cc9fc"],
  ["device-0023", "", "3fd278b6371f30c5"],
  ["device-0023", "any-salt", "3feb375e55436fca"],
  ["device-0023", "update:app-1:main:1.0.0:update-9", "3fdd56a5c392b08f"],
  ["device-0023", "salt:with:colons", "3fb0fbb4e46b5120"],
  ["device-0023", "소금", "3feb5b419f85fde2"],
  ["device-0024", "", "3fe7bb653789fa53"],
  ["device-0024", "any-salt", "3fd1a243f5e6ecdc"],
  ["device-0024", "update:app-1:main:1.0.0:update-9", "3fdf648341069e05"],
  ["device-0024", "salt:with:colons", "3fe73846200c367c"],
  ["device-0024", "소금", "3fe21b3e873dffb9"],
  ["device-0025", "", "3fe2262ea7237df7"],
  ["device-0025", "any-salt", "3fd56ff49eded0c2"],
  ["device-0025", "update:app-1:main:1.0.0:update-9", "3fbb98da472d3b3e"],
  ["device-0025", "salt:with:colons", "3fef62043de40b46"],
  ["device-0025", "소금", "3fc680125e9aa042"],
  ["device-0026", "", "3feb131b05040d3b"],
  ["device-0026", "any-salt", "3fd6348082bb18ff"],
  ["device-0026", "update:app-1:main:1.0.0:update-9", "3fd1beed0c2c5578"],
  ["device-0026", "salt:with:colons", "3fb6d57d2d182f1b"],
  ["device-0026", "소금", "3fed0a3d6b51bbc1"],
  ["device-0027", "", "3fe334d9d6d78c2f"],
  ["device-0027", "any-salt", "3fec1369bb694a23"],
  ["device-0027", "update:app-1:main:1.0.0:update-9", "3fa01c67fa54a75d"],
  ["device-0027", "salt:with:colons", "3faf70d6504cbab5"],
  ["device-0027", "소금", "3fed06c52df894ed"],
  ["device-0028", "", "3fea6609515f9744"],
  ["device-0028", "any-salt", "3fea802c794af8ff"],
  ["device-0028", "update:app-1:main:1.0.0:update-9", "3fd718739a0095a7"],
  ["device-0028", "salt:with:colons", "3fcf0b847deebbb0"],
  ["device-0028", "소금", "3fda85e97cf8aee2"],
  ["device-0029", "", "3fc64ac28091100a"],
  ["device-0029", "any-salt", "3fe483c262dd1713"],
  ["device-0029", "update:app-1:main:1.0.0:update-9", "3fb93255331e1636"],
  ["device-0029", "salt:with:colons", "3febaedded9e1149"],
  ["device-0029", "소금", "3fe43456ab44f706"],
  ["device-0030", "", "3fce081667667488"],
  ["device-0030", "any-salt", "3fe84484b1c12614"],
  ["device-0030", "update:app-1:main:1.0.0:update-9", "3fe4ccc263dc79fd"],
  ["device-0030", "salt:with:colons", "3fdd592b2458b1b1"],
  ["device-0030", "소금", "3fe502f29787652e"],
  ["device-0031", "", "3fdfd076b2793674"],
  ["device-0031", "any-salt", "3fc19da9607782f3"],
  ["device-0031", "update:app-1:main:1.0.0:update-9", "3fe63b853b4e1075"],
  ["device-0031", "salt:with:colons", "3fc139a1391d6f0f"],
  ["device-0031", "소금", "3fd4bb881e10efb4"],
  ["device-0032", "", "3fe407b7ce144152"],
  ["device-0032", "any-salt", "3feff117282a7916"],
  ["device-0032", "update:app-1:main:1.0.0:update-9", "3fd981c8a46ceb06"],
  ["device-0032", "salt:with:colons", "3fe8755f406c6784"],
  ["device-0032", "소금", "3fec00af14b5f350"],
  ["device-0033", "", "3fbce89f6c368811"],
  ["device-0033", "any-salt", "3fd71081344859eb"],
  ["device-0033", "update:app-1:main:1.0.0:update-9", "3fe0bb814639c169"],
  ["device-0033", "salt:with:colons", "3fe2a42cb1f69372"],
  ["device-0033", "소금", "3fd7ec2873876223"],
  ["device-0034", "", "3fea864b3caadedb"],
  ["device-0034", "any-salt", "3fce0c15fa71e8d9"],
  ["device-0034", "update:app-1:main:1.0.0:update-9", "3feef955bb17b3fc"],
  ["device-0034", "salt:with:colons", "3fde934a9858faaf"],
  ["device-0034", "소금", "3fe96c52a69c39cb"],
  ["device-0035", "", "3fe480fb2e1093c0"],
  ["device-0035", "any-salt", "3fbefa1b12e7c0ff"],
  ["device-0035", "update:app-1:main:1.0.0:update-9", "3fd02c7f419903aa"],
  ["device-0035", "salt:with:colons", "3f9babdb218111a0"],
  ["device-0035", "소금", "3fd58204ee029a01"],
  ["device-0036", "", "3fe590a16ca5fa82"],
  ["device-0036", "any-salt", "3fd7e6cc5f59c9df"],
  ["device-0036", "update:app-1:main:1.0.0:update-9", "3febaf4c2cf9da1c"],
  ["device-0036", "salt:with:colons", "3fc4cacc8a063659"],
  ["device-0036", "소금", "3feb046738e27037"],
  ["device-0037", "", "3fe048c920afb410"],
  ["device-0037", "any-salt", "3feebab4f4bb422c"],
  ["device-0037", "update:app-1:main:1.0.0:update-9", "3fe448c03b10456e"],
  ["device-0037", "salt:with:colons", "3fe4783d48532c24"],
  ["device-0037", "소금", "3fedff01963e3812"],
  ["device-0038", "", "3fe702676e6fc1d6"],
  ["device-0038", "any-salt", "3fedf96afbc31285"],
  ["device-0038", "update:app-1:main:1.0.0:update-9", "3fe27967ed8d6b75"],
  ["device-0038", "salt:with:colons", "3fb434adabb9a697"],
  ["device-0038", "소금", "3fd938053d85f48f"],
  ["device-0039", "", "3fe8fa512c361ef5"],
  ["device-0039", "any-salt", "3fc6fed7079d84ea"],
  ["device-0039", "update:app-1:main:1.0.0:update-9", "3fdf109098366d8c"],
  ["device-0039", "salt:with:colons", "3fc9ba3d3218f886"],
  ["device-0039", "소금", "3fed1cf1c3a61bdf"],
  ["device-0040", "", "3fedc1b68215845e"],
  ["device-0040", "any-salt", "3fd83cb98338f4c3"],
  ["device-0040", "update:app-1:main:1.0.0:update-9", "3fbb32bf4032a688"],
  ["device-0040", "salt:with:colons", "3fdfaeba2dee3752"],
  ["device-0040", "소금", "3fe7c33c92b89d23"],
  ["device-0041", "", "3fc45f45d5d9729c"],
  ["device-0041", "any-salt", "3fea42519ef696f7"],
  ["device-0041", "update:app-1:main:1.0.0:update-9", "3fd0a583b5ba5f09"],
  ["device-0041", "salt:with:colons", "3fe087b973df956f"],
  ["device-0041", "소금", "3fdbeb2e4f2a3af4"],
  ["device-0042", "", "3fec7ef46548b3e5"],
  ["device-0042", "any-salt", "3fdf65e0741d9bf2"],
  ["device-0042", "update:app-1:main:1.0.0:update-9", "3fd6a702ae5ba404"],
  ["device-0042", "salt:with:colons", "3fdf111c1dc21547"],
  ["device-0042", "소금", "3fe07acfd5bac6be"],
  ["device-0043", "", "3f9e77bad4e5497f"],
  ["device-0043", "any-salt", "3fc78a0085ea70a4"],
  ["device-0043", "update:app-1:main:1.0.0:update-9", "3fe8ddfc90d1aa55"],
  ["device-0043", "salt:with:colons", "3fd0094de728ad10"],
  ["device-0043", "소금", "3fdeb9aadff5d728"],
  ["device-0044", "", "3fb0651148cfdf84"],
  ["device-0044", "any-salt", "3fccdb94f84c6de7"],
  ["device-0044", "update:app-1:main:1.0.0:update-9", "3fee90c5a13f8190"],
  ["device-0044", "salt:with:colons", "3fdb957fa37a4d64"],
  ["device-0044", "소금", "3fb18a4bde23e92d"],
  ["device-0045", "", "3fe1b330a06c249a"],
  ["device-0045", "any-salt", "3fba7f7756e53d52"],
  ["device-0045", "update:app-1:main:1.0.0:update-9", "3fe715520e313746"],
  ["device-0045", "salt:with:colons", "3fec407b7b336c3b"],
  ["device-0045", "소금", "3fead079ea85aff1"],
  ["device-0046", "", "3fd8b053b99ebf1c"],
  ["device-0046", "any-salt", "3fe9fa396e0f1875"],
  ["device-0046", "update:app-1:main:1.0.0:update-9", "3fd58786f9be2b1a"],
  ["device-0046", "salt:with:colons", "3fec361608ce13d9"],
  ["device-0046", "소금", "3fdeec7d2be682b1"],
  ["device-0047", "", "3fe6d4e1a8d05d7d"],
  ["device-0047", "any-salt", "3fcc01da1859de69"],
  ["device-0047", "update:app-1:main:1.0.0:update-9", "3fe9793749bf905f"],
  ["device-0047", "salt:with:colons", "3fe3372f0f755eb2"],
  ["device-0047", "소금", "3feccd220dd0cb46"],
  ["", "any-salt", "3ff0000000000000"],
  ["", "", "3ff0000000000000"],
  ["a", "", "3fe7f8c45a94da82"],
  ["a", "b", "3fd9e0e8c7aafda3"],
  ["a:b", "c", "3fe61dc09f1018a0"],
  ["a", "b:c", "3fe61dc09f1018a0"],
  ["클라이언트-1", "소금", "3f98b3329c66e306"],
  ["🚀device", "salt🚀", "3fe46e1a937bf7e8"],
  ["00000000-0000-4000-8000-000000000000", "ffffffff-ffff-4fff-bfff-ffffffffffff", "3fa8d3223c1f0ad4"],
  ["x", "update:app:branch:runtime:update", "3fd119563897548c"],
];

// Closest-to-threshold devices found by scanning boundary-N ids against
// salt "boundary-salt" in Go: [percentage, belowId, belowBits, aboveId, aboveBits].
const boundaryVectors: [number, string, string, string, string][] = [
  [1, "boundary-187", "3f637712f9cd1754", "boundary-149", "3f876a4eb2dabaf3"],
  [10, "boundary-7", "3fa7efb73f719179", "boundary-1", "3fbbca5b6fbc1afd"],
  [50, "boundary-0", "3fd39e490f6ce9d9", "boundary-2", "3fe01e283cfbb384"],
  [99, "boundary-12", "3fefaa0bf7a128ef", "boundary-35", "3fefd1bb3656938b"],
];

test("golden vectors match Go float64 bits exactly", () => {
  for (const [clientId, salt, bits] of goldenVectors) {
    assert.equal(
      float64Bits(bucket(clientId, salt)),
      bits,
      `bucket(${JSON.stringify(clientId)}, ${JSON.stringify(salt)})`,
    );
  }
});

test("TestBucketIsDeterministic", () => {
  const clientId = "3f6f1f2e-0000-4000-8000-000000000001";
  const salt = "3f6f1f2e-0000-4000-8000-000000000002";
  const first = bucket(clientId, salt);
  for (let i = 0; i < 10; i++) {
    assert.equal(bucket(clientId, salt), first);
  }
  assert.ok(first >= 0 && first < 1);
});

test("TestEmptyClientIDNeverInRollout", () => {
  for (const pct of [1, 10, 50, 99, 100]) {
    assert.equal(inBucket("", "any-salt", pct), false, `pct=${pct}`);
  }
  assert.equal(bucket("", "any-salt"), 1.0);
  assert.equal(bucket("", ""), 1.0);
});

test("boundary devices straddle each threshold", () => {
  for (const [pct, belowId, belowBits, aboveId, aboveBits] of boundaryVectors) {
    assert.equal(float64Bits(bucket(belowId, "boundary-salt")), belowBits);
    assert.equal(float64Bits(bucket(aboveId, "boundary-salt")), aboveBits);
    assert.equal(inBucket(belowId, "boundary-salt", pct), true, `${belowId} at ${pct}`);
    assert.equal(inBucket(aboveId, "boundary-salt", pct), false, `${aboveId} at ${pct}`);
  }
});

test("percentage 0 and 100 edges", () => {
  for (let i = 0; i < 1000; i++) {
    const id = `device-${i}`;
    assert.equal(inBucket(id, "edge-salt", 0), false);
    // bucket < 1 for these ids, so 100% includes every identified device.
    assert.equal(inBucket(id, "edge-salt", 100), bucket(id, "edge-salt") < 1);
  }
});

test("TestDistributionMatchesPercentage", () => {
  const sampleSize = 100000;
  const ids = Array.from({ length: sampleSize }, (_, i) => `dist-device-${i}`);
  const salt = "distribution-salt";
  // Bucket each device once (pure-TS SHA-256); inBucket is bucket < pct/100,
  // pinned separately by the boundary vectors.
  const buckets = ids.map((id) => bucket(id, salt));
  for (const pct of [1, 10, 50, 99]) {
    let inCount = 0;
    for (const value of buckets) {
      if (value < pct / 100) inCount++;
    }
    const observed = (inCount / sampleSize) * 100;
    assert.ok(Math.abs(observed - pct) <= 1, `observed ${observed}% at pct=${pct}`);
  }
});

test("TestMonotonicStickiness", () => {
  // A device served at percentage N must stay served at every higher
  // percentage, for the same salt.
  // 200 devices (Go uses 1000; pure-TS SHA-256 makes each inBucket call
  // a full hash, and the property is per-device).
  for (let i = 0; i < 200; i++) {
    const id = `mono-device-${i}`;
    let wasIn = false;
    for (let pct = 1; pct <= 99; pct++) {
      const inside = inBucket(id, "mono-salt", pct);
      assert.ok(!(wasIn && !inside), `device ${id} left at pct=${pct}`);
      wasIn = inside;
    }
  }
});

test("TestSaltIndependence", () => {
  // Overlap of two 30% rollouts should be about 9% (0.3 * 0.3), not 30%.
  const sampleSize = 10000;
  let overlap = 0;
  for (let i = 0; i < sampleSize; i++) {
    const id = `overlap-device-${i}`;
    if (inBucket(id, "salt-a", 30) && inBucket(id, "salt-b", 30)) overlap++;
  }
  const observed = (overlap / sampleSize) * 100;
  assert.ok(Math.abs(observed - 9) <= 2, `observed ${observed}% overlap`);
});

test("updateSalt format", () => {
  assert.equal(
    updateSalt("app-1", "main", "1.0.0", "update-9"),
    "update:app-1:main:1.0.0:update-9",
  );
});

test("lone surrogate clientId throws TypeError (hashing path)", () => {
  assert.throws(() => bucket("\uD800", "salt"), TypeError);
  assert.throws(() => bucket("device", "\uDC00"), TypeError);
});
