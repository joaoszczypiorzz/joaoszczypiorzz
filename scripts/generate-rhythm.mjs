// Gera o gráfico "Ritmo no GitHub" e atualiza os dois idiomas do README.
//
// No GitHub Actions:  GITHUB_TOKEN=... node scripts/generate-rhythm.mjs
// No computador:      gh api graphql ... | node scripts/generate-rhythm.mjs --stdin
//
// Só usa datas, quantidades, níveis e totais. Se o total não for igual ao que
// qualquer visitante vê no perfil, para sem alterar nenhum arquivo.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOGIN = 'joaoszczypiorzz';
const RAW = `https://raw.githubusercontent.com/${LOGIN}/${LOGIN}/main/assets`;

export const QUERY = `query($login: String!) {
  user(login: $login) {
    contributionsCollection {
      startedAt
      restrictedContributionsCount
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      totalRepositoryContributions
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount contributionLevel } }
      }
    }
  }
}`;

const LEVELS = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

const THEMES = {
  light: { text: '#1F2328', muted: '#59636E', line: '#D1D9E0', greens: ['#6FDD8B', '#4AC26B', '#2DA44E', '#116329'] },
  dark: { text: '#F0F6FC', muted: '#9198A1', line: '#3D444D', greens: ['#196C2E', '#238636', '#2EA043', '#56D364'] },
};

const MONTHS_SHORT = {
  pt: ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

const MONTHS_LONG = {
  pt: ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

const DAY_MS = 86_400_000;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// Na virada da semana, o total da API pode incluir dias que já saíram do
// calendário. Nesse caso, a atualização fica para a próxima execução.
export class CalendarInTransition extends Error {}

function dateParts(date) {
  const [year, month, day] = date.split('-').map(Number);
  return { year, month: month - 1, day };
}

// ---------- Leitura e validação ----------

export function parseCalendar(response) {
  check(!response?.errors?.length, 'A API do GitHub devolveu um erro.');
  const collection = response?.data?.user?.contributionsCollection;
  const calendar = collection?.contributionCalendar;
  check(calendar && Array.isArray(calendar.weeks), 'A resposta da API está incompleta.');

  const weeks = calendar.weeks.map((week) => {
    check(Array.isArray(week?.contributionDays) && week.contributionDays.length > 0, 'Há uma semana sem dias.');
    return week.contributionDays.map(({ date, contributionCount: count, contributionLevel }) => {
      check(/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && !Number.isNaN(Date.parse(date)), 'Há uma data inválida.');
      check(isCount(count), `Quantidade inválida em ${date}.`);
      const level = LEVELS[contributionLevel];
      check(level !== undefined && (count === 0) === (level === 0), `Nível inválido em ${date}.`);
      return { date, count, level };
    });
  });

  const days = weeks.flat();
  check(days.length >= 364, 'O calendário não cobre um ano.');
  for (let i = 1; i < days.length; i++) {
    check(Date.parse(days[i].date) - Date.parse(days[i - 1].date) === DAY_MS, `Falta um dia antes de ${days[i].date}.`);
  }

  const total = calendar.totalContributions;
  const sum = days.reduce((acc, day) => acc + day.count, 0);
  check(isCount(total) && total > 0, 'O total da API é inválido ou zero.');
  if (sum < total && collection.startedAt?.slice(0, 10) < days[0].date) {
    throw new CalendarInTransition(`O total (${total}) inclui dias que já saíram do calendário (soma: ${sum}).`);
  }
  check(sum === total, `A soma dos dias (${sum}) é diferente do total da API (${total}).`);

  return { weeks, days, total, ...parseTypes(collection, total) };
}

// O número de privadas só aparece quando, com os tipos públicos, completa o total.
function parseTypes(collection, total) {
  const types = {
    commits: collection.totalCommitContributions,
    pullRequests: collection.totalPullRequestContributions,
    reviews: collection.totalPullRequestReviewContributions,
    issues: collection.totalIssueContributions,
    repositories: collection.totalRepositoryContributions,
  };
  const restricted = collection.restrictedContributionsCount;
  const values = Object.values(types);
  const complete = [...values, restricted].every(isCount)
    && values.reduce((acc, n) => acc + n, restricted) === total;
  return { types, restricted: complete && restricted > 0 ? restricted : null };
}

export function parsePublicTotal(html) {
  const match = /([\d,]+)\s+contributions?\s+in\b/.exec(html ?? '');
  check(match, 'Não encontrei o total na página pública do perfil.');
  return Number(match[1].replaceAll(',', ''));
}

export function summarize({ weeks, days }) {
  let streak = 0;
  let run = 0;
  const months = new Map();
  for (const { date, count } of days) {
    run = count > 0 ? run + 1 : 0;
    streak = Math.max(streak, run);
    const key = date.slice(0, 7);
    months.set(key, (months.get(key) ?? 0) + count);
  }

  // Em caso de empate, fica o período mais recente.
  let topMonth = { key: '', count: -1 };
  for (const [key, count] of months) if (count >= topMonth.count) topMonth = { key, count };
  let topWeek = { index: 0, count: -1 };
  weeks.forEach((week, index) => {
    const count = week.reduce((acc, day) => acc + day.count, 0);
    if (count >= topWeek.count) topWeek = { index, count, date: week[0].date };
  });

  return {
    active: days.filter((day) => day.count > 0).length,
    streak,
    topMonth,
    topWeek,
    first: days[0].date,
    last: days.at(-1).date,
  };
}

// ---------- Textos ----------

function shortDate(date, lang) {
  const { month, day } = dateParts(date);
  return lang === 'pt' ? `${day}/${MONTHS_SHORT.pt[month]}` : `${MONTHS_SHORT.en[month]} ${day}`;
}

function fullDate(date, lang) {
  const { year, month, day } = dateParts(date);
  if (lang === 'en') return `${MONTHS_LONG.en[month]} ${day}, ${year}`;
  return `${String(day).padStart(2, '0')}/${String(month + 1).padStart(2, '0')}/${year}`;
}

function joinList(items, lang) {
  if (items.length < 2) return items.join('');
  if (lang === 'pt') return `${items.slice(0, -1).join(', ')} e ${items.at(-1)}`;
  return items.length === 2 ? items.join(' and ') : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

const TYPE_NAMES = {
  pt: { commits: 'commits', pullRequests: 'pull requests', reviews: 'revisões', issues: 'issues', repositories: 'repositórios criados' },
  en: { commits: 'commits', pullRequests: 'pull requests', reviews: 'reviews', issues: 'issues', repositories: 'created repositories' },
};

export function buildCopy(calendar, stats, lang) {
  const { total, types, restricted } = calendar;
  const { active, streak, topMonth, topWeek, first, last } = stats;
  const { year, month } = dateParts(`${topMonth.key}-01`);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const included = Object.keys(types).filter((key) => types[key] > 0).map((key) => TYPE_NAMES[lang][key]);

  if (lang === 'pt') {
    if (restricted) included.push(`${plural(restricted, 'contribuição privada', 'contribuições privadas')}, sem detalhes`);
    return {
      title: 'Contribuições por semana',
      peak: `${topWeek.count} na semana de ${shortDate(topWeek.date, lang)}`,
      alt: `Gráfico com ${plural(total, 'contribuição', 'contribuições')}, um bloco para cada uma, em colunas semanais. A semana que começou em ${fullDate(topWeek.date, lang)} teve o maior total: ${topWeek.count}.`,
      summary: `**${plural(total, 'contribuição', 'contribuições')}** em ${plural(active, 'dia ativo', 'dias ativos')}. Maior sequência: ${plural(streak, 'dia', 'dias')}. Mês com mais contribuições: ${MONTHS_LONG.pt[month]} de ${year}, com ${topMonth.count}.`,
      note: `De ${fullDate(first, lang)} a ${fullDate(last, lang)}.${included.length ? ` Inclui ${joinList(included, lang)}.` : ''}`,
    };
  }

  if (restricted) included.push(`${plural(restricted, 'private contribution', 'private contributions')}, with no details`);
  return {
    title: 'Contributions by week',
    peak: `${topWeek.count} in the week of ${shortDate(topWeek.date, lang)}`,
    alt: `Chart of ${plural(total, 'contribution', 'contributions')}, with one block for each, in weekly columns. The week starting ${fullDate(topWeek.date, lang)} had the highest total: ${topWeek.count}.`,
    summary: `**${plural(total, 'contribution', 'contributions')}** across ${plural(active, 'active day', 'active days')}. Longest streak: ${plural(streak, 'day', 'days')}. Busiest month: ${MONTHS_LONG.en[month]} ${year}, with ${topMonth.count}.`,
    note: `${fullDate(first, lang)} to ${fullDate(last, lang)}.${included.length ? ` Includes ${joinList(included, lang)}.` : ''}`,
  };
}

// ---------- Imagem e README ----------

export function renderSvg({ weeks }, stats, copy, lang, themeName) {
  const theme = THEMES[themeName];
  const WIDTH = 520;
  const HEIGHT = 286;
  const BASE = 246;
  const LEFT = 6;
  const step = (WIDTH - LEFT * 2) / weeks.length;
  const barWidth = step * 0.77;
  const unit = Math.min(3.6, 206 / stats.topWeek.count);
  const blockHeight = unit * 0.75;
  const n = (value) => String(Math.round(value * 100) / 100);

  const paths = ['', '', '', ''];
  const labels = [];

  weeks.forEach((week, index) => {
    const x = LEFT + index * step;
    let pile = 0;
    for (const { date, count, level } of week) {
      const { month, day } = dateParts(date);
      // Um mês sim, outro não, para o texto ser grande o bastante no celular.
      if (day === 1 && month % 2 === 1 && x <= WIDTH - 42) {
        labels.push(`<text x="${n(x)}" y="274" fill="${theme.muted}">${MONTHS_SHORT[lang][month]}</text>`);
      }
      for (let i = 0; i < count; i++) {
        pile += 1;
        paths[level - 1] += `M${n(x)} ${n(BASE - pile * unit)}h${n(barWidth)}v${n(blockHeight)}h-${n(barWidth)}z`;
      }
    }
  });

  const peakX = LEFT + stats.topWeek.index * step;
  const alignEnd = peakX > WIDTH / 2;
  const labelX = alignEnd ? peakX + barWidth : peakX;
  const labelY = BASE - stats.topWeek.count * unit - 10;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="title desc" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif" font-size="20">`,
    `<title id="title">${copy.title}</title>`,
    `<desc id="desc">${copy.alt}</desc>`,
    `<path d="M4 ${BASE + 2}H${WIDTH - 4}" stroke="${theme.line}"/>`,
    ...paths.map((d, i) => (d ? `<path d="${d}" fill="${theme.greens[i]}"/>` : '')).filter(Boolean),
    ...labels,
    `<text x="${n(labelX)}" y="${n(labelY)}" fill="${theme.text}" text-anchor="${alignEnd ? 'end' : 'start'}">${copy.peak}</text>`,
    '</svg>',
    '',
  ].join('\n');
}

export function updateReadme(readme, copy, lang) {
  const START = `<!-- ritmo:${lang}:start -->`;
  const END = `<!-- ritmo:${lang}:end -->`;
  const start = readme.indexOf(START);
  const end = readme.indexOf(END);
  check(
    start >= 0 && end > start && start === readme.lastIndexOf(START) && end === readme.lastIndexOf(END),
    `O README (${lang}) precisa ter um único par de marcadores do ritmo.`,
  );
  const block = [
    START,
    '<picture>',
    `  <source media="(prefers-color-scheme: dark)" srcset="${RAW}/rhythm-${lang}-dark.svg">`,
    `  <img src="${RAW}/rhythm-${lang}-light.svg" width="560" alt="${copy.alt}">`,
    '</picture>',
    '',
    copy.summary,
    '',
    `<sub>${copy.note}</sub>`,
    '',
  ].join('\n');
  return readme.slice(0, start) + block + readme.slice(end);
}

// Prepara tudo na memória. Os arquivos só são gravados se nada falhar.
export async function generate({ response, publicHtml, root }) {
  const calendar = parseCalendar(response);
  const publicTotal = parsePublicTotal(publicHtml);
  check(
    calendar.total === publicTotal,
    `A API mostra ${calendar.total} contribuições, mas o perfil público mostra ${publicTotal}. Nenhum arquivo foi alterado.`,
  );

  const stats = summarize(calendar);
  const outputs = [];
  const readmePath = join(root, 'README.md');
  let readme = await readFile(readmePath, 'utf8');
  for (const lang of ['pt', 'en']) {
    const copy = buildCopy(calendar, stats, lang);
    readme = updateReadme(readme, copy, lang);
    for (const theme of Object.keys(THEMES)) {
      outputs.push([join(root, 'assets', `rhythm-${lang}-${theme}.svg`), renderSvg(calendar, stats, copy, lang, theme)]);
    }
  }

  outputs.push([readmePath, readme]);

  await mkdir(join(root, 'assets'), { recursive: true });
  for (const [path, content] of outputs) await writeFile(path, content);
  return { total: calendar.total, publicTotal, restricted: calendar.restricted, ...stats };
}

// ---------- Execução ----------

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text.replace(/^﻿/, ''));
}

async function fetchCalendar() {
  const token = process.env.GITHUB_TOKEN;
  check(token, 'Defina GITHUB_TOKEN ou use --stdin.');
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-rhythm' },
    body: JSON.stringify({ query: QUERY, variables: { login: LOGIN } }),
    signal: AbortSignal.timeout(30_000),
  });
  check(res.ok, `A API do GitHub respondeu com HTTP ${res.status}.`);
  return res.json();
}

// Sem login de propósito: mostra o mesmo total que qualquer visitante vê.
async function fetchPublicPage() {
  const res = await fetch(`https://github.com/users/${LOGIN}/contributions`, {
    headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept-Language': 'en-US', 'User-Agent': 'profile-rhythm' },
    signal: AbortSignal.timeout(30_000),
  });
  check(res.ok, `A página pública respondeu com HTTP ${res.status}.`);
  return res.text();
}

const scriptPath = fileURLToPath(import.meta.url);

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    if (process.argv.includes('--print-query')) {
      console.log(QUERY);
    } else {
      const response = process.argv.includes('--stdin') ? await readStdin() : await fetchCalendar();
      const publicHtml = await fetchPublicPage();
      const result = await generate({ response, publicHtml, root: resolve(dirname(scriptPath), '..') });
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    if (error instanceof CalendarInTransition) {
      console.log(`Atualização adiada: ${error.message} Nenhum arquivo foi alterado.`);
    } else {
      console.error(`Erro: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
