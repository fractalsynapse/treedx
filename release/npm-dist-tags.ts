import { pathToFileURL } from 'node:url';

export async function readNpmDistTags(packageName: string, request = fetch): Promise<Record<string, string>> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(packageName)}`;
  const response = await request(url, {
    headers: { accept: 'application/vnd.npm.install-v1+json', 'cache-control': 'no-cache' },
  });
  if (response.status === 404) return {};
  if (!response.ok) throw new Error(`npm dist-tag lookup for ${packageName} returned ${response.status}`);

  const metadata: { 'dist-tags'?: unknown } | null = await response.json();
  const tags = metadata?.['dist-tags'];
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags) ||
      Object.values(tags).some((version) => typeof version !== 'string')) {
    throw new Error(`Invalid npm dist-tags for ${packageName}`);
  }
  return tags as Record<string, string>;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await readNpmDistTags(process.argv[2])));
}
