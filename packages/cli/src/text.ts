export function size(bytes: number): string {
  const kb = Math.max(1, Math.round(bytes / 1024));
  return kb >= 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${kb} KB`;
}
