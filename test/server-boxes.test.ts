import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The server boxes run as root. Root never reads, writes, moves, removes or changes the owner of a path in
// a folder another user can write (the clubora user's /srv/clubora, signer B's home): a link planted there
// would point root at another file (review L-21, L-30). And no value from a file the clubora user writes
// reaches a command line unchecked (review L-31).

const DIR = join(import.meta.dir, "..", "deploy", "cofer");
// the boxes are in the private repo only: there every box is checked; the published copy checks the
// same rules on sample lines kept in step with the boxes (below), so it never just skips
const PRIVATE = existsSync(DIR);
const boxes = PRIVATE ? readdirSync(DIR).filter((f) => f.endsWith(".sh")) : [];
const read = (f: string) => readFileSync(join(DIR, f), "utf8");

/** user-owned folders, by the variable names the boxes use for them */
const USER_PATH = /"?\$\{?(H|SBH|ENVD|LOG)\b/;
const ROOT_FILE_OP = /(^|[;&|(]\s*|\s)(mv|chown|chmod|rm|install|cp|tee|ln|tail|cat|shred)\s[^#]*"?\$\{?(H|SBH|ENVD|LOG)\b|>>?\s*"?\$\{?(H|SBH|ENVD)\b/;
/** through the owning user: sudo -u, the boxes' `as` helper, or inside a block run as that user */
const THROUGH_USER = /sudo -u|^\s*as |\bas (bash|sh|mkdir|chmod|ln|cat|tee|test|grep)\b|\bsb (cat|shred|rm)\b|\bsbcat\b|tmux new-session/;

/** the only root operations left on such paths, each with the reason it cannot be redirected */
const ALLOWED: Record<string, string> = {
  // box-setup: the home itself (/srv is root's; clubora cannot replace /srv/clubora) and the first folders,
  // checked not to be links just before (a resumed run)
  'chmod 750 "$H"': "box-setup",
  'install -d -o "$U" -g "$U" -m 750 "$H/releases" "$H/env" "$H/logs" "$H/.secrets"': "box-setup, after the link check",
  // a signer B user made by the same run a line above: nothing can be planted in its new home yet
  'chmod 700 "$SBH"': "fresh user",
  'install -o "$SB" -g "$SB" -m 600 "$OLD/keystore.json" "$SBH/keystore.json"': "fresh user (RESUME=0 only)",
  'install -o "$SB" -g "$SB" -m 644 "$OLD/keystore.json.addr" "$SBH/keystore.json.addr"': "fresh user (RESUME=0 only)",
  'install -o "$SB" -g "$SB" -m 600 "$OLD/secret" "$SBH/secret"': "fresh user (RESUME=0 only)",
};

/** lines of the release install's block that the clubora user runs (as bash -c '...' sh "$H" "$N") */
function asBlockLines(src: string): Set<number> {
  const lines = src.split("\n");
  const inside = new Set<number>();
  let open = false;
  lines.forEach((l, i) => {
    if (/as bash -c '/.test(l) && !/'\s*(sh|$)/.test(l.replace(/as bash -c '/, ""))) open = true;
    if (open) inside.add(i);
    if (open && /' sh "\$H"/.test(l)) open = false;
  });
  return inside;
}

/** the rule as the box test applies it to one line outside a clubora-run block */
const rootOnUserPath = (l: string) => !/^\s*#/.test(l) && ROOT_FILE_OP.test(l) && !THROUGH_USER.test(l) && !Object.keys(ALLOWED).some((a) => l.trim() === a || l.trim().startsWith(a));

describe("the root-on-user-path rule itself (both repos)", () => {
  test("the rule catches the old lines (they would fail it)", () => {
    const old = [
      'umask 077; printf \'%s\' "$SBS" > "$H/.secrets/signer-b-secret"; unset SBS',
      'chown "$U:$U" "$H/.secrets/signer-b-secret"',
      'chown -hR "$U:$U" "$N/ship"; mv "$N/ship" "$H/ship"',
      'mv "$N/main.bundle" "$H/ship-work/main.bundle"',
      'tail -5 "$SBH/signer-b.log"',
      'shred -u "$SBH/keystore.json" "$SBH/secret"',
      'cp "$SBH/keystore.json" "$SBH/keystore.json.addr" "$SBH/signer-b.js" "$SBH/secret" "$T/"',
    ];
    for (const l of old) expect(rootOnUserPath(l)).toBe(true);
    expect(USER_PATH.test(old[0]!)).toBe(true);
  });

  test("the way the boxes do it now passes it", () => {
    const now = [
      'printf \'%s\' "$SBS" | as sh -c \'umask 077; cat > "$1"\' sh "$H/.secrets/signer-b-secret"',
      'sudo -u "$U" cat "$H/env/testnet.chain.env"',
      'sb shred -u "$SBH/keystore.json"',
      'chmod 750 "$H"',
      '# mv "$N/ship" "$H/ship" (a comment)',
    ];
    for (const l of now) expect(rootOnUserPath(l)).toBe(false);
  });
});

describe.skipIf(!PRIVATE)("server boxes: root never works on user-owned paths itself (L-21, L-30)", () => {
  for (const f of boxes) {
    test(f, () => {
      const src = read(f);
      const block = asBlockLines(src);
      const bad = src
        .split("\n")
        .map((l, i) => ({ l, i }))
        .filter(({ l, i }) => !block.has(i) && rootOnUserPath(l))
        .map(({ l, i }) => `${f}:${i + 1}: ${l.trim()}`);
      expect(bad).toEqual([]);
    });
  }

  test("release install: the clubora user moves the bundle in, with mv -T", () => {
    const src = read("box-release-install.sh");
    expect(src).toContain('chown -hR "$U:$U" "$N"; chmod 711 "$X"');
    expect(src).toMatch(/as bash -c 'set -e; H=\$1 N=\$2/);
    expect(src).toContain('mv -T "$N/ship" "$H/ship"');
    expect(src).toContain('mv -T "$N/main.bundle" "$H/ship-work/main.bundle"');
    expect(src).not.toMatch(/^mv "\$N\//m);
  });

  test("ship.sh: the release is moved into place by the clubora user", () => {
    const src = read("ship.sh");
    expect(src).not.toContain('chown -R clubora:clubora \\"\\$D\\"');
    expect(src).toContain("sudo -u clubora sh -c 'rm -rf");
  });
});

/** the two check patterns every box uses for signer B's oracle and RPC (kept in step by the test below) */
const ORACLE_CHECK = '[[ "$ORACLE" =~ ^0x[0-9a-fA-F]{40}$ ]]';
const RPC_CHECK = '[[ "$RPC" =~ ^https://[A-Za-z0-9.:/-]+$ ]]';
const SAMPLE_CHECKS = [`${ORACLE_CHECK} || stop "oracle"`, `${RPC_CHECK} || stop "rpc"`];
const boxChecks = (file: string) => read(file).split("\n").filter((l) => /^\s*\[\[ "\$(ORACLE|RPC)" =~/.test(l)).map((l) => l.trim());

/** runs check lines for ORACLE and RPC on the given values; returns the STOP text or "ok" */
async function runChecks(file: string | null, oracle: string, rpc: string): Promise<string> {
  const checks = file ? boxChecks(file) : SAMPLE_CHECKS;
  expect(checks.length).toBe(2);
  const script = `stop() { echo "STOP: $*"; exit 1; }\nNET=x ENVD=x\nORACLE=$1 RPC=$2\n${checks.join("\n")}\necho ok\n`;
  const p = Bun.spawn(["bash", "-c", script, "bash", oracle, rpc], { stdout: "pipe", stderr: "pipe" });
  return (await new Response(p.stdout).text()).trim();
}

const good = ["0x5ca3cf94b50d27eeed90dab68c74ea03722d70db", "https://rpc.example.org/v1/abc-1"] as const;
const attacks: [string, string][] = [
  ["0x5ca3cf94b50d27eeed90dab68c74ea03722d70db' ; touch /tmp/pwned ; '", good[1]],
  ["$(id)", good[1]],
  [good[0], "https://rpc.example.org/'$(touch /tmp/pwned)'"],
  [good[0], "https://rpc.example.org/ x; id"],
  [good[0], "http://rpc.example.org"],
  [good[0], "https://rpc.example.org/\nSIGNER_B_PORT=1"],
];

describe("signer B's oracle and RPC check patterns (both repos)", () => {
  test("good values pass", async () => {
    expect(await runChecks(null, good[0], good[1])).toBe("ok");
  });
  test("injected values stop", async () => {
    for (const [o, r] of attacks) expect(await runChecks(null, o, r)).toStartWith("STOP:");
  });
});

describe.skipIf(!PRIVATE)("signer B's oracle and RPC are checked and quoted (L-31)", () => {
  for (const f of ["up.sh", "move-signer-b.sh", "box-signer-b-testnet.sh"]) {
    test(`${f}: uses the same two check patterns as the published test`, () => {
      const c = boxChecks(f);
      expect(c[0]).toStartWith(`${ORACLE_CHECK} || stop `);
      expect(c[1]).toStartWith(`${RPC_CHECK} || stop `);
    });
    test(`${f}: good values pass`, async () => {
      expect(await runChecks(f, good[0], good[1])).toBe("ok");
    });
    test(`${f}: injected values stop the box`, async () => {
      for (const [o, r] of attacks) expect(await runChecks(f, o, r)).toStartWith("STOP:");
    });
    test(`${f}: the values reach signer B's command only through printf %q`, () => {
      const src = read(f);
      expect(src).toMatch(/printf '[^']*SIGNER_B_ORACLE=%q[^']*SIGNER_B_RPC_URL=%q/);
      expect(src).not.toMatch(/SIGNER_B_ORACLE='?\$ORACLE/);
      expect(src).not.toMatch(/SIGNER_B_RPC_URL='?\$RPC/);
    });
  }

  test("up.sh and move-signer-b.sh read the chain file through the clubora user", () => {
    expect(read("up.sh")).toContain("ORACLE=$(as grep -E '^ELYSIUM_ORACLE='");
    expect(read("move-signer-b.sh")).toContain("ORACLE=$(sudo -u \"$U\" grep -E '^ELYSIUM_ORACLE='");
  });
});

describe.skipIf(!PRIVATE)("box S1 runs again for a new oracle after the old copy is shredded", () => {
  test("the old copy in /root/clubora-signer is needed only for a new user", () => {
    const src = read("box-signer-b-testnet.sh");
    expect(src).toContain('[ $HAVE_OLD = 1 ] || stop "no signer B keystore, address and secret in $OLD"');
    expect(src).toMatch(/if \[ \$HAVE_OLD = 1 \]; then\n\s+cmp -s "\$OLD\/keystore.json" <\(sbcat/);
    expect(src).toContain('ADDR=$(sbcat "$SBH/keystore.json.addr"');
  });
});
