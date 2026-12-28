export const treeDxImages = {
  'treedx-image': 'ghcr.io/fractalsynapse/treedx',
  'treedx-profiler-image': 'ghcr.io/fractalsynapse/treedx-profiler',
} as const;

export function verifyImageIdentities(artifacts: readonly { id: string; kind: string; identity: string; digest: string }[]) {
  const images = artifacts.filter(({ kind }) => kind === 'oci-image');
  if (images.length !== Object.keys(treeDxImages).length) {
    throw new Error('Candidate must contain the service and profiler OCI manifests.');
  }
  for (const [id, repository] of Object.entries(treeDxImages)) {
    const image = images.find((entry) => entry.id === id);
    if (!image || image.identity !== `${repository}@${image.digest}`) {
      throw new Error(`Candidate has the wrong OCI identity for ${id}.`);
    }
  }
}
