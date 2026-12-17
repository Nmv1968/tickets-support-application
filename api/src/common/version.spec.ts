import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../../..');

/** The versions a file of npm says of its own project: a lock file says it twice. */
function versionsOf(file: string): (string | undefined)[] {
  const read = JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as { version?: string; packages?: Record<string, { version?: string }> };
  return read.packages ? [read.version, read.packages[''].version] : [read.version];
}

// A release is one: what the manifest of a package of a space says (`appVersion`), and what the MCP
// server tells the assistant, come from these files.
describe('the version of the application', () => {
  it('is the same in the API, the web and the MCP server, and in their lock files', () => {
    const files = ['api', 'web', 'mcp'].flatMap((folder) => [`${folder}/package.json`, `${folder}/package-lock.json`]);
    const [version] = versionsOf('api/package.json');

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(files.map((file) => [file, ...new Set(versionsOf(file))])).toEqual(files.map((file) => [file, version]));
  });
});
