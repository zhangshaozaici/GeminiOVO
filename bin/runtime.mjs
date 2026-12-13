import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const VERSION = pkg.version;
export const NODE_RANGE = pkg.engines.node;

export function cliCommand(command) {
  return process.env.npm_lifecycle_event ? `npm run ${command} --` : `gemini-ovo ${command}`;
}

// Also embedded in the standalone launcher. Accept the stable LTS ranges in package.json.
export function isSupportedNodeVersion(version = process.versions.node) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const current = version.split('.').map(Number);
  return NODE_RANGE.split(' || ').some((range) => {
    const match = /^(\^|>=)(\d+)\.(\d+)\.(\d+)$/.exec(range);
    if (!match) throw new Error('Unsupported engines.node syntax: ' + range);
    const [major, minor, patch] = match.slice(2).map(Number);
    if (current[0] !== major) return match[1] === '>=' && current[0] > major;
    return current[1] > minor || (current[1] === minor && current[2] >= patch);
  });
}
