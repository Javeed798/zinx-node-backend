/**
 * Language catalog shared by the API (validation, editor metadata) and the runner
 * (how to compile + run). `{file}` / `{dir}` are substituted by the drivers.
 */

export type LanguageSpec = {
  id: string;
  label: string;
  monaco: string;
  file: string;
  image: string;
  compile?: string[];
  run: string[];
  /** Local binaries the process driver needs on PATH. */
  requires: string[];
  starter: string;
};

export const LANGUAGES: readonly LanguageSpec[] = [
  {
    id: 'javascript',
    label: 'JavaScript (Node.js)',
    monaco: 'javascript',
    file: 'main.js',
    image: 'node:22-alpine',
    run: ['node', '{file}'],
    requires: ['node'],
    starter: "const input = require('fs').readFileSync(0, 'utf8');\n\n// Write your solution here\nconsole.log(input.trim());\n",
  },
  {
    id: 'typescript',
    label: 'TypeScript',
    monaco: 'typescript',
    file: 'main.ts',
    image: 'node:22-alpine',
    run: ['node', '--experimental-strip-types', '--no-warnings', '{file}'],
    requires: ['node'],
    starter: "import { readFileSync } from 'node:fs';\n\nconst input: string = readFileSync(0, 'utf8');\nconsole.log(input.trim());\n",
  },
  {
    id: 'python',
    label: 'Python 3',
    monaco: 'python',
    file: 'main.py',
    image: 'python:3.12-alpine',
    run: ['python3', '-u', '{file}'],
    requires: ['python3'],
    starter: 'import sys\n\ndata = sys.stdin.read()\n\n# Write your solution here\nprint(data.strip())\n',
  },
  {
    id: 'java',
    label: 'Java',
    monaco: 'java',
    file: 'Main.java',
    image: 'eclipse-temurin:21-jdk-alpine',
    compile: ['javac', '-d', '{dir}', '{file}'],
    run: ['java', '-Xss64m', '-cp', '{dir}', 'Main'],
    requires: ['javac', 'java'],
    starter:
      'import java.util.*;\nimport java.io.*;\n\npublic class Main {\n    public static void main(String[] args) throws IOException {\n        BufferedReader br = new BufferedReader(new InputStreamReader(System.in));\n        String line = br.readLine();\n        System.out.println(line == null ? "" : line.trim());\n    }\n}\n',
  },
  {
    id: 'cpp',
    label: 'C++ 17',
    monaco: 'cpp',
    file: 'main.cpp',
    image: 'gcc:13',
    compile: ['g++', '-std=c++17', '-O2', '-o', '{dir}/main', '{file}'],
    run: ['{dir}/main'],
    requires: ['g++'],
    starter: '#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    string s;\n    getline(cin, s);\n    cout << s << "\\n";\n    return 0;\n}\n',
  },
  {
    id: 'c',
    label: 'C',
    monaco: 'c',
    file: 'main.c',
    image: 'gcc:13',
    compile: ['gcc', '-O2', '-std=c11', '-o', '{dir}/main', '{file}', '-lm'],
    run: ['{dir}/main'],
    requires: ['gcc'],
    starter: '#include <stdio.h>\n\nint main(void) {\n    char buf[1024];\n    if (fgets(buf, sizeof buf, stdin)) printf("%s", buf);\n    return 0;\n}\n',
  },
  {
    id: 'go',
    label: 'Go',
    monaco: 'go',
    file: 'main.go',
    image: 'golang:1.23-alpine',
    compile: ['go', 'build', '-o', '{dir}/main', '{file}'],
    run: ['{dir}/main'],
    requires: ['go'],
    starter: 'package main\n\nimport (\n\t"bufio"\n\t"fmt"\n\t"os"\n)\n\nfunc main() {\n\tr := bufio.NewReader(os.Stdin)\n\tline, _ := r.ReadString(\'\\n\')\n\tfmt.Print(line)\n}\n',
  },
  {
    id: 'ruby',
    label: 'Ruby',
    monaco: 'ruby',
    file: 'main.rb',
    image: 'ruby:3.3-alpine',
    run: ['ruby', '{file}'],
    requires: ['ruby'],
    starter: 'input = STDIN.read\nputs input.strip\n',
  },
  {
    id: 'php',
    label: 'PHP',
    monaco: 'php',
    file: 'main.php',
    image: 'php:8.3-cli-alpine',
    run: ['php', '{file}'],
    requires: ['php'],
    starter: '<?php\n$input = trim(stream_get_contents(STDIN));\necho $input . PHP_EOL;\n',
  },
  {
    id: 'rust',
    label: 'Rust',
    monaco: 'rust',
    file: 'main.rs',
    image: 'rust:1.82-alpine',
    compile: ['rustc', '-O', '-o', '{dir}/main', '{file}'],
    run: ['{dir}/main'],
    requires: ['rustc'],
    starter: 'use std::io::{self, Read};\n\nfn main() {\n    let mut s = String::new();\n    io::stdin().read_to_string(&mut s).unwrap();\n    println!("{}", s.trim());\n}\n',
  },
  {
    id: 'sql',
    label: 'SQL (SQLite)',
    monaco: 'sql',
    file: 'query.sql',
    image: '',
    run: [],
    requires: [],
    starter: '-- Write your query below\nSELECT 1;\n',
  },
];

export function languageById(id: string): LanguageSpec | undefined {
  return LANGUAGES.find((l) => l.id === id);
}

export function publicLanguages(available?: readonly string[]) {
  return LANGUAGES.map((l) => ({
    id: l.id,
    label: l.label,
    monaco: l.monaco,
    file: l.file,
    starter: l.starter,
    available: available ? available.includes(l.id) : null,
  }));
}
