#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SETUP = ['.security/lint.py', '.cursor/install-lint.sh', '.lint/ruff.toml', '.lint/eslint.config.mjs', '.lint/tsconfig.json',
         '.lint/reader.mjs', '.lint/package.json', '.lint/package-lock.json', 'pyrightconfig.json', 'package.json']
FILES = {
    'src/add.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
    'src/legacy.ts': 'export const legacy: number = "text";\n// an old note\nexport const kept = 1;\n',
    'tests/helper.ts': 'export const helper = 1;\n',
    'scripts/old.js': 'export const value = 1;\n',
    '.security/old.py': 'import os\n\n\ndef ok():\n    return 1\n',
    '.githooks/old': '#!/bin/sh\n# an old shell note\necho ok\n',
}
NEW_TYPE_ERROR = {'src/new.ts': 'export const wrong: number = "text";\n'}
NEW_LINT = {'scripts/dup.js': 'export const settings = { mode: 1, mode: 2 };\n'}
NEW_COMMENT_TS = {'src/commented.ts': 'export const x = 1; // says what the code does\n'}
NEW_COMMENT_PY = {'.security/commented.py': 'VALUE = 1  # says what the code does\n'}
NEW_COMMENT_SH = {'.githooks/commented': '#!/bin/sh\n# says what the code does\necho ok\n'}


class LintStep(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix='lint-probe-')
        cls.addClassCleanup(temp.cleanup)
        first = cls()
        first.dir = cls.template = Path(temp.name) / 'template'
        first.dir.mkdir()
        first.git('init', '-q', '-b', 'main')
        for name in SETUP:
            first.write({name: (ROOT / name).read_text()})
        first.write({'.gitignore': 'node_modules/\n'})
        (first.dir / 'node_modules').symlink_to(ROOT / 'node_modules')
        first.write(FILES)
        first.commit('base')
        made = first.lint('baseline')
        first.assertEqual(made.returncode, 0, made.stdout + made.stderr)
        cls.base = first.commit('baseline')

    def setUp(self):
        self.dir = self.template.parent / self.id().rsplit('.', 1)[-1]
        shutil.copytree(self.template, self.dir, symlinks=True)

    def git(self, *args):
        result = subprocess.run(['git', '-c', 'user.email=probe@users.noreply.github.com', '-c', 'user.name=Probe',
                                 '-c', 'commit.gpgsign=false'] + list(args), cwd=self.dir, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, 'git %s: %s' % (' '.join(args), result.stderr))
        return result.stdout.strip()

    def write(self, files):
        for name, text in files.items():
            path = self.dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            if text is None:
                path.unlink()
            else:
                path.write_text(text)
                if text.startswith('#!'):
                    path.chmod(0o755)

    def commit(self, message, files=None):
        self.write(files or {})
        self.git('add', '-A')
        self.git('commit', '-q', '--no-verify', '-m', message)
        return self.git('rev-parse', 'HEAD')

    def lint(self, mode, base=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith('LOCAL_GATE_')}
        if base:
            env['LOCAL_GATE_BASE'] = base
        return subprocess.run([sys.executable, '.security/lint.py', mode], cwd=self.dir, env=env, capture_output=True, text=True)

    def blocked(self, files, expect):
        self.commit('change', files)
        result = self.lint('gate', self.base)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('Types and lint BLOCKED', result.stdout)
        for text in expect:
            self.assertIn(text, result.stdout)
        return result.stdout

    def test_held_findings_moved_lines_allowed_comments_and_lookalikes_pass(self):
        self.commit('allowed', {
            'src/legacy.ts': '\n\nexport const legacy: number = "text";\n// an old note\nexport const kept = 1;\n',
            '.githooks/old': '#!/bin/sh\n\n# an old shell note\necho ok\n',
            'src/strings.ts': 'export const url = "http://example.com//path";\nexport const pattern = /a\\/\\/b|\\/\\*x/;\n'
                              'export const note = `// inside a template ${url} /* not a comment */`;\nexport const hash = "#!/bin/sh";\n',
            '.security/strings.py': 'TEXT = "# not a comment"\nOTHER = """\n# inside\n"""\n',
            'src/license.ts': '/* SPDX-License-Identifier: MIT */\nexport const l = 1;\n',
            'src/upstream.ts': '// https://github.com/microsoft/TypeScript/issues/12345\nexport const u = 1;\n',
            'bin/tool': '#!/usr/bin/env python3\nprint(1)\n',
            'tests/uses.ts': "import { helper } from './helper.js';\nexport const v = helper;\n",
        })
        result = self.lint('gate', self.base)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_every_kind_of_new_finding_fails_the_gate(self):
        out = self.blocked({
            **NEW_TYPE_ERROR, **NEW_LINT, **NEW_COMMENT_TS, **NEW_COMMENT_PY, **NEW_COMMENT_SH,
            '.security/broken.py': 'import os\nos.nope(1)\nprint(missing_name)\n',
            '.security/doc.py': 'def f():\n    """Explains f."""\n    return 1\n',
            'src/off.ts': '// @ts-ignore\nexport const bad: number = "text";\n',
            'src/uses.ts': "import { helper } from '../tests/helper.js';\nexport const v = helper;\n",
        }, [
            'tsc TS2322 src/new.ts:1',
            'eslint no-dupe-keys scripts/dup.js:1',
            'pyright reportAttributeAccessIssue:module .security/broken.py:2',
            'ruff F821 .security/broken.py:3',
            'comments no-comment src/commented.ts:1',
            'comments no-comment .security/commented.py:1',
            'comments no-comment .githooks/commented:2',
            'comments no-docstring .security/doc.py:2',
            'suppress inline-suppression src/off.ts:1',
            'imports no-test-or-fixture-import src/uses.ts:1',
        ])
        self.assertNotIn('legacy.ts', out)

    def test_a_grown_baseline_a_changed_rule_a_reworded_note_and_an_unreadable_file_fail(self):
        data = json.loads((self.dir / '.lint/baseline.json').read_text())
        data['findings'][0]['count'] += 1
        self.blocked({'.lint/baseline.json': json.dumps(data, indent=1) + '\n'}, ['the baseline grew'])
        self.blocked({
            '.lint/ruff.toml': (ROOT / '.lint/ruff.toml').read_text() + '\n# widened\n',
            'src/legacy.ts': 'export const legacy: number = "text";\n// an old note, reworded\nexport const kept = 1;\n',
            'src/broken.ts': 'export const = ;\n',
        }, ['lint-policy-review', 'comments no-comment src/legacy.ts:2', 'comments unreadable-javascript src/broken.ts'])

    def test_the_commit_hook_passes_a_held_line_and_blocks_a_staged_comment_and_lint_finding(self):
        self.write({'src/legacy.ts': '\nexport const legacy: number = "text";\n// an old note\nexport const kept = 1;\n'})
        self.git('add', '-A')
        passing = self.lint('staged')
        self.assertEqual(passing.returncode, 0, passing.stdout + passing.stderr)
        self.write({**NEW_COMMENT_TS, **NEW_LINT})
        self.git('add', '-A')
        failing = self.lint('staged')
        self.assertEqual(failing.returncode, 1, failing.stdout + failing.stderr)
        self.assertIn('comments no-comment src/commented.ts:1', failing.stdout)
        self.assertIn('eslint no-dupe-keys scripts/dup.js:1', failing.stdout)

    def test_a_tool_that_reads_nothing_is_an_error_not_a_pass(self):
        (self.dir / 'node_modules').unlink()
        result = self.lint('gate', self.base)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('npm ci', result.stdout)


if __name__ == '__main__':
    unittest.main()
