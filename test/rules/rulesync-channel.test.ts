import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  channelPrompt,
  findAiglobal,
  readGlobalConfig,
  resolveRulesyncDir,
  setBatonRef,
  type GlobalConfigResult,
} from "#src/rules/rulesync-channel";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "baton-rulesync-"));
}

function entry(ref: string): string {
  return `{ "source": "https://github.com/SpeculoAI/baton.git", "transport": "git", "ref": ${JSON.stringify(ref)}, "skills": ["*"] }`;
}

/** Whole-text expectation: the one `"ref"` value changes, every other byte stays. */
function onlyRef(text: string, from: string, to: string): string {
  const token = `"ref": ${JSON.stringify(from)}`;
  const at = text.indexOf(token);
  assert.equal(at, text.lastIndexOf(token));
  return text.slice(0, at) + `"ref": ${JSON.stringify(to)}` + text.slice(at + token.length);
}

const replaceRows: { name: string; ref: string; from: string; text: string }[] = [
  {
    name: "replaces ref and keeps comments, trailing commas, and other bytes",
    ref: "v0.9.0",
    from: "old-baton",
    text: `{
  // SpeculoAI/baton
  "sources": [
    { "source": "https://example.com/x", "note": "keep // SpeculoAI/baton", "ref": "main", },
    /* { "source": "SpeculoAI/baton", "ref": "hidden" } */
    {
      "skills": ["*"],
      "source": "https://github.com/SpeculoAI/baton.git",
      "ref": "old-baton",
    },
  ],
}
`,
  },
  {
    name: "matches shorthand SpeculoAI/baton",
    ref: "main",
    from: "dev",
    text: `{ "sources": [ { "source": "SpeculoAI/baton", "ref": "dev" } ] }`,
  },
  {
    name: "matches shorthand with .git",
    ref: "main",
    from: "dev",
    text: `{ "sources": [ { "source": "SpeculoAI/baton.git", "ref": "dev" } ] }`,
  },
  {
    name: "matches https without .git",
    ref: "main",
    from: "dev",
    text: `{ "sources": [ { "source": "https://github.com/SpeculoAI/baton", "ref": "dev" } ] }`,
  },
  {
    name: "matches the source case-insensitively",
    ref: "main",
    from: "dev",
    text: `{ "sources": [ { "source": "HTTPS://GitHub.com/speculoai/BATON.GIT", "ref": "dev" } ] }`,
  },
];

for (const row of replaceRows) {
  test(`setBatonRef: ${row.name}`, () => {
    const got = setBatonRef(row.text, row.ref);
    assert.equal(got.from, row.from);
    assert.equal(got.text, onlyRef(row.text, row.from, row.ref));
  });
}

const editRows: { name: string; ref: string; from: string | null; text: string; want: string }[] = [
  {
    name: "replaces only the ref string and keeps key spacing",
    ref: "main",
    from: "dev",
    text: `{ "sources": [ { "source": "SpeculoAI/baton", "ref" : "dev" } ] }`,
    want: `{ "sources": [ { "source": "SpeculoAI/baton", "ref" : "main" } ] }`,
  },
  {
    name: "escapes a ref value that contains a quote",
    ref: 'a"b',
    from: "dev",
    text: `{ "sources": [ { "source": "SpeculoAI/baton", "ref": "dev" } ] }`,
    want: `{ "sources": [ { "source": "SpeculoAI/baton", "ref": "a\\"b" } ] }`,
  },
  {
    name: "inserts ref after { when the entry has none",
    ref: "v1",
    from: null,
    text: `{ "sources": [{ "source": "speculoai/baton", "skills": ["*"], }] }`,
    want: `{ "sources": [{"ref": "v1",  "source": "speculoai/baton", "skills": ["*"], }] }`,
  },
  {
    name: "inserts ref into a multiline entry",
    ref: "v1",
    from: null,
    text: `{
  "sources": [
    {
      "skills": ["*"],
      "source": "https://github.com/SpeculoAI/baton.git",
      "transport": "git",
    },
  ],
}
`,
    want: `{
  "sources": [
    {"ref": "v1", 
      "skills": ["*"],
      "source": "https://github.com/SpeculoAI/baton.git",
      "transport": "git",
    },
  ],
}
`,
  },
  {
    name: "inserts an entry into a non-empty array and does not treat comments or other strings as entries",
    ref: "v1",
    from: null,
    text: `{
  "note": "SpeculoAI/baton",
  "sources": [
    /* { "source": "SpeculoAI/baton", "ref": "no" } */
    // SpeculoAI/baton
    {
      "source": "https://github.com/other/repo.git",
      "ref": "keep",
      "meta": { "source": "SpeculoAI/baton", "ref": "keep2" },
    },
  ],
}
`,
    want: `{
  "note": "SpeculoAI/baton",
  "sources": [
    ${entry("v1")},
    /* { "source": "SpeculoAI/baton", "ref": "no" } */
    // SpeculoAI/baton
    {
      "source": "https://github.com/other/repo.git",
      "ref": "keep",
      "meta": { "source": "SpeculoAI/baton", "ref": "keep2" },
    },
  ],
}
`,
  },
  {
    name: "inserts a newline before the old element when it shares the line with [",
    ref: "v1",
    from: null,
    text: `{ "sources": [{ "source": "other" }] }`,
    want: `{ "sources": [\n${entry("v1")},\n{ "source": "other" }] }`,
  },
  {
    name: "inserts into an empty sources array without a comma",
    ref: "v1",
    from: null,
    text: `{ "sources": [] }`,
    want: `{ "sources": [${entry("v1")}] }`,
  },
  {
    name: "treats a comment inside an empty sources array as empty",
    ref: "v1",
    from: null,
    text: `{ "sources": [ /* empty SpeculoAI/baton */ ] }`,
    want: `{ "sources": [${entry("v1")} /* empty SpeculoAI/baton */ ] }`,
  },
];

for (const row of editRows) {
  test(`setBatonRef: ${row.name}`, () => {
    const got = setBatonRef(row.text, row.ref);
    assert.equal(got.from, row.from);
    assert.equal(got.text, row.want);
  });
}

const errorRows: { name: string; ref: string; text: string; match: RegExp; entry: boolean }[] = [
  {
    name: "throws when sources is missing and shows the entry to add",
    ref: "v1",
    text: `{ "targets": ["cursor"] }`,
    match: /No top-level "sources" array/,
    entry: true,
  },
  {
    name: "throws when sources exists only as a nested key",
    ref: "v1",
    text: `{ "extra": { "sources": [ { "source": "SpeculoAI/baton", "ref": "a" } ] } }`,
    match: /No top-level "sources" array/,
    entry: true,
  },
  {
    name: "throws when the version is written as SpeculoAI/baton@v0.8.3",
    ref: "v1",
    text: `{ "sources": [ { "source": "SpeculoAI/baton@v0.8.3" } ] }`,
    match: /"ref" key/,
    entry: false,
  },
  {
    name: "throws when the source uses @ref:path",
    ref: "v1",
    text: `{ "sources": [ { "source": "SpeculoAI/baton@main:.agents/skills" } ] }`,
    match: /"ref" key/,
    entry: false,
  },
  {
    name: "throws when an https source pins @ref",
    ref: "v1",
    text: `{ "sources": [ { "source": "https://github.com/SpeculoAI/baton.git@v0.8.3" } ] }`,
    match: /"ref" key/,
    entry: false,
  },
  {
    name: "throws when two baton entries are present",
    ref: "v1",
    text: `{
  "sources": [
    { "source": "https://github.com/SpeculoAI/baton.git", "ref": "a" },
    { "source": "speculoai/baton", "ref": "b" }
  ]
}`,
    match: /Keep one SpeculoAI\/baton entry, delete the others/,
    entry: false,
  },
  {
    name: "throws when ref is not a string",
    ref: "v1",
    text: `{ "sources": [ { "source": "SpeculoAI/baton", "ref": 1 } ] }`,
    match: /not a string/,
    entry: false,
  },
  {
    name: "throws when sources is not an array and shows the entry",
    ref: "v1",
    text: `{ "sources": { "source": "SpeculoAI/baton" } }`,
    match: /not an array/,
    entry: true,
  },
];

for (const row of errorRows) {
  test(`setBatonRef: ${row.name}`, () => {
    assert.throws(
      () => setBatonRef(row.text, row.ref),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, row.match);
        if (row.entry) assert.ok(err.message.includes(entry(row.ref)));
        return true;
      },
    );
  });
}

const globalRows: { name: string; body: string | null; want: GlobalConfigResult }[] = [
  { name: "missing", body: null, want: "missing" },
  { name: "unreadable", body: `{ broken`, want: "error" },
  { name: "global false", body: `{ "global": false, "targets": ["cursor"] }`, want: "not-global" },
  { name: "global string", body: `{ "global": "true" }`, want: "not-global" },
  { name: "global absent", body: `{ "targets": ["cursor"] }`, want: "not-global" },
  {
    name: "invalid targets stay not-global when global is not true",
    body: `{ "global": false, "targets": 1 }`,
    want: "not-global",
  },
  {
    name: "default targets",
    body: `{ "global": true, }`,
    want: { global: true, targets: ["claudecode", "codexcli", "opencode"] },
  },
  {
    name: "comments and trailing comma",
    body: `{
  // keep
  "global": true,
  "targets": ["cursor",],
}
`,
    want: { global: true, targets: ["cursor"] },
  },
  {
    name: "star targets",
    body: `{ "global": true, "targets": "*" }`,
    want: { global: true, targets: "*" },
  },
  {
    name: "object targets",
    body: `{ "global": true, "targets": { "cursor": "*", "codexcli": ["rules", "mcp"] } }`,
    want: { global: true, targets: { cursor: "*", codexcli: ["rules", "mcp"] } },
  },
  { name: "bad targets", body: `{ "global": true, "targets": [1] }`, want: "error" },
];

test("readGlobalConfig distinguishes missing, unreadable, and not global", () => {
  const dir = tmp();
  const file = path.join(dir, "rulesync.jsonc");
  for (const row of globalRows) {
    if (row.body == null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, row.body);
    assert.deepEqual(readGlobalConfig(dir), row.want, row.name);
  }
  fs.writeFileSync(file, `{ "global": false }`);
  fs.writeFileSync(
    path.join(dir, "rulesync.local.jsonc"),
    `{ "global": true, "targets": ["cursor"] }`,
  );
  assert.equal(readGlobalConfig(dir), "not-global");
});

test("findAiglobal accepts only <home>/.aiglobal when that rulesync.jsonc is global", () => {
  const home = tmp();
  assert.equal(findAiglobal(home), null);
  const other = path.join(home, "aiglobal");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "rulesync.jsonc"), `{ "global": true }`);
  assert.equal(findAiglobal(home), null);
  const dir = path.join(home, ".aiglobal");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "rulesync.local.jsonc"), `{ "global": true }`);
  assert.equal(findAiglobal(home), null);
  fs.writeFileSync(path.join(dir, "rulesync.jsonc"), `{ "global": false }`);
  assert.equal(findAiglobal(home), null);
  fs.writeFileSync(path.join(dir, "rulesync.jsonc"), `{ nope`);
  assert.equal(findAiglobal(home), null);
  fs.writeFileSync(path.join(dir, "rulesync.jsonc"), `{ "global": true, "targets": ["cursor"] }`);
  assert.equal(findAiglobal(home), dir);
});

test("channelPrompt asks only when install is interactive, rulesync is on PATH, and nothing is chosen yet", () => {
  const dir = "/home/me/.aiglobal";
  const open = {
    via: undefined,
    hasRecord: false,
    interactive: true,
    rulesyncOnPath: true,
    aiglobal: dir,
  };
  const rows: {
    name: string;
    input: Parameters<typeof channelPrompt>[0];
    want: ReturnType<typeof channelPrompt>;
  }[] = [
    {
      name: "not interactive (non-TTY, not install, or --only)",
      input: { ...open, interactive: false },
      want: null,
    },
    { name: "--dry-run still asks when interactive", input: open, want: { confirm: dir } },
    { name: "--via plugin skips the prompt", input: { ...open, via: "plugin" }, want: null },
    { name: "--via rulesync skips the prompt", input: { ...open, via: "rulesync" }, want: null },
    {
      name: "a recorded rulesync_source skips the prompt",
      input: { ...open, hasRecord: true },
      want: null,
    },
    { name: "已有插件宿主记录", input: { ...open, hasRecord: true }, want: null },
    { name: "rulesync missing from PATH", input: { ...open, rulesyncOnPath: false }, want: null },
    {
      name: "rulesync missing from PATH and no ~/.aiglobal",
      input: { ...open, rulesyncOnPath: false, aiglobal: null },
      want: null,
    },
    { name: "rulesync on PATH and ~/.aiglobal found", input: open, want: { confirm: dir } },
    {
      name: "rulesync on PATH but no global config",
      input: { ...open, aiglobal: null },
      want: { askDir: true },
    },
  ];
  for (const row of rows) assert.deepEqual(channelPrompt(row.input), row.want, row.name);
});

test("resolveRulesyncDir expands ~ and resolves to an absolute path", () => {
  const home = "/home/me";
  const rows: { name: string; dir: string; want: string }[] = [
    { name: "~ is home", dir: "~", want: path.resolve(home) },
    { name: "~/x expands under home", dir: "~/x", want: path.resolve(home, "x") },
    {
      name: "~/.aiglobal expands under home",
      dir: "~/.aiglobal",
      want: path.resolve(home, ".aiglobal"),
    },
    { name: "relative path resolves from cwd", dir: "rel/dir", want: path.resolve("rel/dir") },
    { name: "dot resolves from cwd", dir: ".", want: path.resolve(".") },
    { name: "absolute path stays absolute", dir: "/tmp/rules", want: path.resolve("/tmp/rules") },
    { name: "~user is not expanded", dir: "~other/x", want: path.resolve("~other/x") },
  ];
  for (const row of rows) assert.equal(resolveRulesyncDir(row.dir, home), row.want, row.name);
});
