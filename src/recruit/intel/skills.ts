/**
 * Canonical skill taxonomy with aliases. Matching is case-insensitive on
 * word boundaries; the canonical label is what we store and display.
 */
const SKILL_GROUPS: Record<string, readonly (string | readonly [string, ...string[]])[]> = {
  languages: [
    ['JavaScript', 'javascript', 'js', 'ecmascript', 'es6'],
    ['TypeScript', 'typescript', 'ts'],
    ['Python', 'python', 'python3'],
    ['Java', 'java'],
    ['C', 'c language', 'ansi c'],
    ['C++', 'c++', 'cpp'],
    ['C#', 'c#', 'csharp', 'c sharp'],
    ['Go', 'golang', 'go lang'],
    ['Rust', 'rust'],
    ['PHP', 'php'],
    ['Ruby', 'ruby'],
    ['Kotlin', 'kotlin'],
    ['Swift', 'swift'],
    ['Scala', 'scala'],
    ['R', 'r programming', 'r language'],
    ['SQL', 'sql'],
    ['Bash', 'bash', 'shell scripting', 'shell'],
    ['Dart', 'dart'],
    ['Elixir', 'elixir'],
  ],
  frontend: [
    ['React', 'react', 'react.js', 'reactjs'],
    ['Next.js', 'next.js', 'nextjs'],
    ['Vue.js', 'vue', 'vue.js', 'vuejs'],
    ['Angular', 'angular', 'angularjs'],
    ['Svelte', 'svelte'],
    ['Redux', 'redux'],
    ['HTML', 'html', 'html5'],
    ['CSS', 'css', 'css3'],
    ['Tailwind CSS', 'tailwind', 'tailwindcss'],
    ['Sass', 'sass', 'scss'],
    ['Webpack', 'webpack'],
    ['Vite', 'vite'],
    ['React Native', 'react native'],
    ['Flutter', 'flutter'],
  ],
  backend: [
    ['Node.js', 'node', 'node.js', 'nodejs'],
    ['Express', 'express', 'express.js'],
    ['NestJS', 'nestjs', 'nest.js'],
    ['Django', 'django'],
    ['Flask', 'flask'],
    ['FastAPI', 'fastapi'],
    ['Spring Boot', 'spring boot', 'spring'],
    ['Ruby on Rails', 'rails', 'ruby on rails'],
    ['Laravel', 'laravel'],
    ['.NET', '.net', 'dotnet', 'asp.net'],
    ['GraphQL', 'graphql'],
    ['REST APIs', 'rest', 'restful', 'rest api', 'rest apis'],
    ['gRPC', 'grpc'],
    ['Microservices', 'microservices', 'micro-services'],
  ],
  data: [
    ['PostgreSQL', 'postgresql', 'postgres'],
    ['MySQL', 'mysql'],
    ['MongoDB', 'mongodb', 'mongo'],
    ['Redis', 'redis'],
    ['Elasticsearch', 'elasticsearch', 'elastic search'],
    ['Kafka', 'kafka', 'apache kafka'],
    ['RabbitMQ', 'rabbitmq'],
    ['Apache Spark', 'spark', 'pyspark', 'apache spark'],
    ['Airflow', 'airflow'],
    ['Snowflake', 'snowflake'],
    ['BigQuery', 'bigquery'],
    ['Pandas', 'pandas'],
    ['NumPy', 'numpy'],
    ['Power BI', 'power bi', 'powerbi'],
    ['Tableau', 'tableau'],
    ['ETL', 'etl'],
    ['Data Modeling', 'data modeling', 'data modelling'],
  ],
  ai: [
    ['Machine Learning', 'machine learning', 'ml'],
    ['Deep Learning', 'deep learning'],
    ['TensorFlow', 'tensorflow'],
    ['PyTorch', 'pytorch'],
    ['scikit-learn', 'scikit-learn', 'sklearn'],
    ['NLP', 'nlp', 'natural language processing'],
    ['Computer Vision', 'computer vision'],
    ['LLMs', 'llm', 'llms', 'large language models', 'generative ai', 'genai'],
  ],
  cloud: [
    ['AWS', 'aws', 'amazon web services'],
    ['Azure', 'azure', 'microsoft azure'],
    ['GCP', 'gcp', 'google cloud', 'google cloud platform'],
    ['Docker', 'docker'],
    ['Kubernetes', 'kubernetes', 'k8s'],
    ['Terraform', 'terraform'],
    ['Ansible', 'ansible'],
    ['CI/CD', 'ci/cd', 'continuous integration', 'continuous delivery'],
    ['Jenkins', 'jenkins'],
    ['GitHub Actions', 'github actions'],
    ['Linux', 'linux', 'unix'],
    ['Nginx', 'nginx'],
    ['Serverless', 'serverless', 'lambda'],
  ],
  practices: [
    ['Git', 'git'],
    ['Agile', 'agile', 'scrum', 'kanban'],
    ['TDD', 'tdd', 'test driven development', 'test-driven development'],
    ['Unit Testing', 'unit testing', 'jest', 'mocha', 'pytest', 'junit'],
    ['System Design', 'system design', 'distributed systems'],
    ['Data Structures', 'data structures', 'algorithms', 'dsa'],
    ['Security', 'application security', 'owasp', 'cybersecurity'],
    ['UI/UX Design', 'ui/ux', 'ux design', 'ui design', 'figma'],
    ['Product Management', 'product management', 'roadmapping'],
  ],
  business: [
    ['Sales', 'sales', 'b2b sales'],
    ['Marketing', 'marketing', 'digital marketing'],
    ['SEO', 'seo'],
    ['Accounting', 'accounting', 'bookkeeping'],
    ['Financial Analysis', 'financial analysis', 'financial modeling'],
    ['Recruiting', 'recruiting', 'talent acquisition'],
    ['Customer Success', 'customer success', 'account management'],
    ['Excel', 'excel', 'ms excel', 'microsoft excel'],
    ['Salesforce', 'salesforce'],
  ],
};

export const SOFT_SKILLS = [
  'Communication',
  'Leadership',
  'Teamwork',
  'Collaboration',
  'Problem Solving',
  'Critical Thinking',
  'Time Management',
  'Adaptability',
  'Mentoring',
  'Stakeholder Management',
  'Negotiation',
  'Presentation',
  'Attention to Detail',
  'Ownership',
] as const;

type SkillEntry = { canonical: string; group: string; patterns: RegExp[] };

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function boundaryPattern(alias: string): RegExp {
  // Word-ish boundary that tolerates symbols such as "c++", ".net", "node.js".
  return new RegExp(`(^|[^a-z0-9+#.])${escapeRegex(alias.toLowerCase())}(?=$|[^a-z0-9+#])`, 'i');
}

const ENTRIES: SkillEntry[] = Object.entries(SKILL_GROUPS).flatMap(([group, items]) =>
  items.map((item) => {
    const [canonical, ...aliases] = typeof item === 'string' ? [item, item] : item;
    // Single-letter / very ambiguous aliases only match the canonical label with context.
    const safe = (aliases.length ? aliases : [canonical]).filter((alias) => alias.length > 1 || alias === 'c');
    return { canonical, group, patterns: safe.filter((a) => a !== 'c' && a !== 'r').map(boundaryPattern) };
  }),
);

const CANONICAL_BY_LOWER = new Map<string, string>();
for (const [, items] of Object.entries(SKILL_GROUPS)) {
  for (const item of items) {
    const list = typeof item === 'string' ? [item] : item;
    for (const alias of list) CANONICAL_BY_LOWER.set(alias.toLowerCase(), list[0]);
  }
}

/** Maps a free-text skill to its canonical label (falls back to a trimmed title-cased value). */
export function canonicalSkill(raw: string): string {
  const value = raw.trim();
  const lower = value.toLowerCase();
  const found =
    CANONICAL_BY_LOWER.get(lower) ??
    CANONICAL_BY_LOWER.get(lower.replace(/\s+js$/, '.js')) ??
    CANONICAL_BY_LOWER.get(lower.replace(/[\s.-]+/g, ''));
  if (found) return found;
  return value;
}

export function skillKey(raw: string): string {
  return canonicalSkill(raw).toLowerCase();
}

export function extractSkills(text: string): string[] {
  const lower = ` ${text.toLowerCase()} `;
  const found = new Set<string>();
  for (const entry of ENTRIES) {
    if (entry.patterns.some((pattern) => pattern.test(lower))) found.add(entry.canonical);
  }
  if (/(^|[^a-z])c\s*(\/|,|and)\s*c\+\+/i.test(text) || /\bansi c\b/i.test(text)) found.add('C');
  return [...found];
}

export function extractSoftSkills(text: string): string[] {
  const lower = text.toLowerCase();
  return SOFT_SKILLS.filter((skill) => lower.includes(skill.toLowerCase()));
}

export function skillGroup(skill: string): string | null {
  const canonical = canonicalSkill(skill);
  return ENTRIES.find((entry) => entry.canonical === canonical)?.group ?? null;
}

/** Skills that frequently substitute each other; used to award partial credit. */
const RELATED: readonly (readonly string[])[] = [
  ['React', 'Next.js', 'React Native'],
  ['JavaScript', 'TypeScript'],
  ['PostgreSQL', 'MySQL', 'SQL'],
  ['AWS', 'Azure', 'GCP'],
  ['Docker', 'Kubernetes'],
  ['Express', 'NestJS', 'Node.js'],
  ['Django', 'Flask', 'FastAPI'],
  ['Vue.js', 'Angular', 'React', 'Svelte'],
  ['TensorFlow', 'PyTorch'],
  ['Jenkins', 'GitHub Actions', 'CI/CD'],
];

export function relatedSkills(skill: string): string[] {
  const canonical = canonicalSkill(skill);
  return RELATED.filter((group) => group.includes(canonical)).flatMap((group) => group.filter((s) => s !== canonical));
}

export function allCanonicalSkills(): string[] {
  return ENTRIES.map((entry) => entry.canonical).sort((a, b) => a.localeCompare(b));
}
