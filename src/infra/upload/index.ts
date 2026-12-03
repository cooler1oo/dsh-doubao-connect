/**
 * Public barrel for `src/infra/upload/`.
 *
 * @module dsh-doubao-connect/infra/upload
 */
export {
  amzDateNow,
  signImageX,
  type SignInput,
} from './sigv4.ts'

export {
  DEFAULT_METADATA_JITTER_RANGE_MS,
  TOS_PUT_CONCURRENCY,
  uploadImage,
  uploadImages,
  type PendingImage,
  type UploadImageOptions,
} from './upload-client.ts'
