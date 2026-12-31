// Port of internal/bucketmigration/base.go. The Go Id field and ID
// method collide after renaming (both id), so the field is idInternal
// and the method keeps id (PORTING.md section 1 collision rule b).
// Up/Down are async because migrations do I/O; a nil upFunc/downFunc
// throws when called, as Go panics calling a nil func field.

import type { Bucket, Migration } from "./migration.ts";

export class BaseMigration implements Migration {
  idInternal = "";
  time = 0n;
  upFunc: ((b: Bucket) => Promise<void>) | null = null;
  downFunc: ((b: Bucket) => Promise<void>) | null = null;

  constructor(init?: Partial<BaseMigration>) {
    Object.assign(this, init);
  }

  id(): string {
    return this.idInternal;
  }

  timestamp(): bigint {
    return this.time;
  }

  async up(b: Bucket): Promise<void> {
    if (this.upFunc === null) {
      throw new TypeError("bucketmigration: BaseMigration.upFunc is nil");
    }
    await this.upFunc(b);
  }

  async down(b: Bucket): Promise<void> {
    if (this.downFunc === null) {
      throw new TypeError("bucketmigration: BaseMigration.downFunc is nil");
    }
    await this.downFunc(b);
  }
}
