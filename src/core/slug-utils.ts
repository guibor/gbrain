const VALID_SLUG_RE = /^[a-z0-9][a-z0-9/_-]*$/;

export interface FilenameNormalizationProposal {
  fromPath: string;
  toPath: string;
  currentSlug: string;
  normalizedSlug: string;
}

export function isValidSlug(slug: string): boolean {
  return Boolean(slug) && !/\.\./.test(slug) && !/^\//.test(slug) && VALID_SLUG_RE.test(slug);
}

export function pathToSlug(filePath: string, repoPrefix?: string): string {
  let slug = stripMarkdownExtension(filePath);
  slug = slug.replace(/\\/g, '/');
  slug = slug.replace(/^\.\//, '');
  slug = slug.replace(/^\//, '');
  if (repoPrefix) slug = `${repoPrefix}/${slug}`;
  return slug;
}

export function inferSlugFromFilePath(filePath?: string): string {
  if (!filePath) return 'untitled';
  return pathToSlug(filePath).toLowerCase();
}

export function normalizeRelativeMarkdownPath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  const extMatch = normalized.match(/\.md$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '';
  const stem = ext ? normalized.slice(0, -ext.length) : normalized;
  const parts = stem.split('/').filter(Boolean).map(normalizePathSegment);
  return `${parts.join('/')}${ext}`;
}

export function getFilenameNormalizationProposal(relativePath: string): FilenameNormalizationProposal | null {
  const currentSlug = inferSlugFromFilePath(relativePath);
  const toPath = normalizeRelativeMarkdownPath(relativePath);
  const normalizedSlug = pathToSlug(toPath).toLowerCase();
  if (fromPathKey(relativePath) === toPath && currentSlug === normalizedSlug) return null;
  return {
    fromPath: fromPathKey(relativePath),
    toPath,
    currentSlug,
    normalizedSlug,
  };
}

function stripMarkdownExtension(filePath: string): string {
  return filePath.replace(/\.md$/i, '');
}

function normalizePathSegment(segment: string): string {
  const normalized = segment
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return normalized || 'untitled';
}

function fromPathKey(relativePath: string): string {
  return relativePath.replace(/\\/g, '/');
}
