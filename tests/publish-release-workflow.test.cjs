'use strict';

// Drift guards for .github/workflows/publish-release.yml.
// A published npm version is permanent past the 72 hour unpublish window, so the
// invariants below are checked here rather than left to review.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.join(__dirname, '..', '.github', 'workflows', 'publish-release.yml'),
  'utf8'
);

// Split the jobs mapping into one block of text per job. Job keys are the only
// two-space-indented keys with no inline value, so the heading regex is enough
// without pulling in a YAML parser (this repo ships no yaml dependency).
const jobs = (() => {
  const jobsIndex = workflow.indexOf('\njobs:');
  assert.notEqual(jobsIndex, -1, "publish-release.yml has no 'jobs:' mapping");
  const section = workflow.slice(jobsIndex);
  const heading = /^ {2}([a-z][a-z0-9-]*):$/gm;
  const blocks = new Map();
  let previous = null;
  let match;
  while ((match = heading.exec(section)) !== null) {
    if (previous) blocks.set(previous.name, section.slice(previous.end, match.index));
    previous = { name: match[1], end: heading.lastIndex };
  }
  if (previous) blocks.set(previous.name, section.slice(previous.end));
  return blocks;
})();

test('publish job can authenticate to npm over OIDC', () => {
  assert.ok(jobs.has('publish'), 'no publish job');
  assert.match(
    jobs.get('publish'),
    /id-token: write/,
    'publish cannot authenticate to npm without id-token: write'
  );
});

test('publish job declares an environment so npm can require the claim', () => {
  assert.match(
    jobs.get('publish'),
    /environment:\s+(?:name: )?npm-release\b/,
    'the OIDC token carries no environment claim without an environment'
  );
});

test('publish job holds no contents token', () => {
  // It has no checkout: the tarball arrives as the build job's artifact.
  assert.doesNotMatch(
    jobs.get('publish'),
    /contents:/,
    'publish should hold nothing but id-token while publishing'
  );
});

test('the build runs where no npm credential can be minted', () => {
  // npm ci and npm pack run package scripts, so they stay out of the job that
  // holds id-token. check-conventions (publish-build) checks the publish job.
  assert.ok(jobs.has('build'), 'no build job');
  assert.doesNotMatch(jobs.get('build'), /id-token/);
  assert.match(jobs.get('build'), /npm pack/);
  assert.match(jobs.get('publish'), /needs: build/);
});

test('publish is gated on release-please creating a release', () => {
  assert.match(jobs.get('build'), /needs\.release-please\.outputs\.release_created/);
  assert.match(
    jobs.get('release-please'),
    /release_created: \$\{\{ steps\.release\.outputs\.release_created \}\}/,
    'release-please must export release_created for the gate to ever be true'
  );
});

test('a prerelease reaching the release path is tagged rather than made latest', () => {
  // Reachable only via a Release-As footer, but npm publishes are permanent,
  // so the release path must not assume 'latest'.
  const publish = jobs.get('publish');
  assert.match(
    publish,
    /case "\$version" in/,
    'the release publish does not branch on the version'
  );
  assert.match(
    publish,
    /npm publish \S+ --tag "\$tag"/,
    'a prerelease from the release path would move latest'
  );
});

test('the publish only accepts a plain local tarball', () => {
  const job = jobs.get('publish');
  assert.match(job, /set -- \.\/dist\/\*\.tgz/, 'npm reads a bare dist/x.tgz as GitHub shorthand');
  assert.match(
    job,
    /is not a plain npm pack tarball/,
    'nothing rejects a tarball npm would read differently'
  );
  assert.match(
    job,
    /\["access", "tag", "provenance"\]\.includes\(key\)/,
    'nothing stops the tarball redirecting the publish through publishConfig'
  );
});

test('npm is new enough for trusted publishing', () => {
  // Trusted publishing needs npm >= 11.5.1, first bundled with Node 24.5.
  // lts/* is the newest LTS line, 24 or later, so its npm is new enough.
  assert.match(jobs.get('publish'), /node-version: (lts\/\*|2[4-9]|[3-9]\d)/);
});

test('top-level permissions are empty so each job scopes its own', () => {
  assert.match(workflow, /^permissions: \{\}$/m);
});
