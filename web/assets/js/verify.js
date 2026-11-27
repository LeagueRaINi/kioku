// Re-verification wording for files. Files on a bucket with checksums were verified by the bucket on
// upload; re-checking them ("Deep verify") downloads the object once from the bucket to the server.
import { confirmDialog } from './components/dialog.js';

export function isBucketVerified(file) {
  return file?.verify_method === 'bucket_checksum';
}

export function verifyLabel(file) {
  return isBucketVerified(file) ? 'Deep verify' : 'Verify again';
}

/** How the file's integrity was established, or null when it has not been verified. */
export function verifyMethodText(file) {
  if (file?.verify_method === 'bucket_checksum') return "Verified by the bucket's checksums on upload";
  if (file?.verify_method === 'read_back') return 'Verified by re-reading the stored file';
  return null;
}

/** Bucket-verified files need a confirmation (the deep check costs a full download); others pass. */
export function confirmVerify(file) {
  if (!isBucketVerified(file)) return Promise.resolve(true);
  return confirmDialog({
    title: `Deep verify “${file.name}”?`,
    message: "The bucket already checked this file's checksums when it was uploaded. A deep verify downloads the whole file once from the bucket to the server and re-hashes it.",
    details: 'This can take a while for large files.',
    confirmLabel: 'Deep verify',
    icon: 'shield-check',
  });
}
