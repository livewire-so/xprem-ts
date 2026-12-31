// Port of internal/services/blob_service.go.

export interface BlobRepository {
  filterExistingHashes(
    ctx: AbortSignal,
    appId: string,
    hashes: string[],
  ): Promise<string[] | null>;
}

export class BlobService {
  blobRepoInternal: BlobRepository;

  constructor(blobRepo: BlobRepository) {
    this.blobRepoInternal = blobRepo;
  }
}

export function newBlobService(blobRepo: BlobRepository): BlobService {
  return new BlobService(blobRepo);
}

