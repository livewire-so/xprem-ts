// Stage-10 A-12 flake hardening. Under the default parallel pool
// this suite failed 6/209 on a small (2-CPU) VM and passed 209/209
// serially: the failures were resource contention, not assertions.
// Pin the pool to a single fork so the result no longer depends on
// how many cores the runner happens to have. The suite is small
// enough that serial file execution costs seconds, not minutes;
// revisit only with a measured clean parallel window on a small
// runner, not on a many-core developer machine.
export default {
  test: {
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
};
