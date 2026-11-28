// Tests of the viewer logic: the main inline script of index.html runs in a VM context and exposes its pure
// functions on window.RgaaViewer. Reports are built with the real merge code, so producer and viewer stay in sync.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildPageEntry, loadCatalog } from '../scripts/report.mjs';

const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.html'), 'utf8');
const main = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('function parseAudit'));
const window = {};
runInNewContext(main, { window, URL, document: { addEventListener() { } } });
const {
    parseAudit, applyDecisions, buildEntryPrompt, buildCriterionPrompt,
    computeConformity, statementForm, statementFileName, buildStatement, RGAA_FR,
} = window.RgaaViewer;

// Values created in the VM context have their own prototypes: compare plain copies.
const plain = v => JSON.parse(JSON.stringify(v));
const catalog = loadCatalog();
const ENV = { playwright_mcp: '0.0.83', chromium: '155.0.8059.12' };

function auditedPage(url, auditedAt, extra = {}) {
    const criteria = catalog.criteria.map(ref => (ref.method === 'manual_required'
        ? { number: ref.number, status: 'to_verify', finding: 'A human must check this.' }
        : { number: ref.number, status: 'compliant' }));
    criteria[0] = {
        number: '1.1', status: 'non_compliant', affected_elements: ['header img'], finding: 'The logo has no alt attribute.',
        faulty_code: '<img src="/logo.svg">', expected_correction: 'Add an alt attribute.',
    };
    return buildPageEntry({ url, http_status: 200, criteria, ...extra }, catalog, auditedAt);
}

function report(pages, date = '2026-10-09') {
    return JSON.stringify({ date, reference_framework: catalog.referenceFramework, environment: ENV, pages });
}

const HOME = auditedPage('https://www.example.com/', '2026-10-09T10:00:00Z', { final_url: 'https://www.example.com/home' });
const CONTACT = auditedPage('https://www.example.com/contact', '2026-10-09T10:30:00Z');
const MISSING = buildPageEntry({ url: 'https://www.example.com/old', http_status: 404, error: 'HTTP 404 Not Found', criteria: [] }, catalog, '2026-10-09T11:00:00Z');

describe('parseAudit', () => {
    test('reads a report written by the merge, including a page that could not be audited', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        assert.equal(A.pages.length, 3);
        assert.equal(A.auditedCount, 2);
        assert.equal(A.criteria.length, 106);
        assert.equal(A.entries.length, 212);
        assert.deepEqual(plain(A.pages.map(p => p.error)), ['', 'HTTP 404 Not Found', '']);
        assert.equal(A.pages[0].finalUrl, 'https://www.example.com/home');
        assert.equal(A.pages[1].finalUrl, '');
        assert.equal(A.criteria[0].title, catalog.criteria[0].title);
        assert.equal(A.meta.reference, 'RGAA 4.1.2');
        assert.equal(A.scope[0], 2);
    });

    test('identifies done marks by page URL, page audit timestamp and criterion', () => {
        const A = parseAudit(report([HOME]));
        const e = A.entries[0];
        assert.equal(e.doneId, 'https://www.example.com/|2026-10-09T10:00:00Z|1.1');
        assert.equal(A.keyByDoneId.get(e.doneId), e.key);
    });

    test('keeps the same storage partition when pages are added, not for another date or site', () => {
        const partial = parseAudit(report([HOME]));
        const complete = parseAudit(report([HOME, MISSING, CONTACT]));
        assert.equal(complete.reportId, partial.reportId);
        assert.notEqual(parseAudit(report([HOME], '2026-10-10')).reportId, partial.reportId);
        assert.notEqual(parseAudit(report([auditedPage('https://other.example/', '2026-10-09T10:00:00Z')])).reportId, partial.reportId);
    });

    test('accepts an error page without criteria, rejects an audited page without criteria', () => {
        const { criteria, ...withoutCriteria } = MISSING;
        assert.equal(parseAudit(report([HOME, withoutCriteria])).auditedCount, 1);
        const { criteria: c2, ...brokenPage } = CONTACT;
        assert.throws(() => parseAudit(report([brokenPage])), /page #1 has no "criteria" array/);
        assert.throws(() => parseAudit('{"pages": []}'), /missing or empty "pages" array/);
    });
});

describe('agent prompts', () => {
    test('the entry prompt mentions the redirection and counts audited pages only', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        const prompt = buildEntryPrompt(A, A.entries[0], '');
        assert.match(prompt, /^# Fix RGAA criterion 1\.1 on \/\n/);
        assert.match(prompt, /- Page: https:\/\/www\.example\.com\/, redirected to https:\/\/www\.example\.com\/home \(audited 2026-10-09T10:00:00Z\)/);
        assert.match(prompt, /- Audit: RGAA 4\.1\.2, 2026-10-09 \(environment: playwright_mcp 0\.0\.83, chromium 155\.0\.8059\.12\)/);
        assert.match(prompt, /- Scope: non-compliant or to verify on 2\/2 audited pages; the cause may be shared/);
        assert.match(prompt, /- The same faulty code was also captured on: \/contact\./);
    });

    test('the all-pages prompt groups identical faulty code and leaves out done entries', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        const prompt = buildCriterionPrompt(A, 0, {}, 'Stack: static HTML.');
        assert.match(prompt, /## Project context\n\nStack: static HTML\./);
        assert.match(prompt, /### Issue 1: identical faulty code on 2 pages/);
        assert.match(prompt, /- https:\/\/www\.example\.com\/, redirected to https:\/\/www\.example\.com\/home \(Non-compliant, automated\)/);
        const contactKey = A.entries.find(e => e.path === '/contact' && e.number === '1.1').key;
        const partial = buildCriterionPrompt(A, 0, { [contactKey]: true }, '');
        assert.match(partial, /1 entry already marked as done in the audit viewer is left out\./);
        assert.equal(buildCriterionPrompt(A, 0, Object.fromEntries(A.critMarkable[0].map(k => [k, true])), ''), null);
    });

    test('a decided entry keeps its agent result in the prompt', () => {
        const A = parseAudit(report([HOME]));
        const tv = A.entries.find(e => e.agentStatus === 'to_verify');
        applyDecisions(A, { [tv.number]: 'non_compliant' });
        const prompt = buildEntryPrompt(A, tv, '');
        assert.match(prompt, /^# Fix RGAA criterion /);
        assert.match(prompt, /- Status: Non-compliant \(site decision of the reviewer; agent result: to verify\); detection method: manual required/);
    });
});

const MANUAL = catalog.criteria.filter(c => c.method === 'manual_required').map(c => c.number);
const decideAll = status => Object.fromEntries(MANUAL.map(n => [n, status]));
const TODAY = '2026-11-28';

describe('site decisions', () => {
    test('replace the non-compliant and to-verify entries of the criterion on every page, and nothing else', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        assert.equal(A.critDecidable[0], true);
        assert.equal(A.critDecidable[1], false);
        applyDecisions(A, { '1.1': 'compliant', '1.2': 'non_compliant', [MANUAL[0]]: 'not_applicable', '9.9': 'compliant', '2.1': 'bogus' });
        const byNum = n => A.entries.filter(e => e.number === n);
        assert.deepEqual(plain(byNum('1.1').map(e => [e.agentStatus, e.status, e.decision, e.markable])), [['non_compliant', 'compliant', 'compliant', false], ['non_compliant', 'compliant', 'compliant', false]]);
        // 1.2 is compliant for the agent: a decision does not touch it
        assert.deepEqual(plain(byNum('1.2').map(e => e.status)), ['compliant', 'compliant']);
        assert.deepEqual(plain(byNum(MANUAL[0]).map(e => e.status)), ['not_applicable', 'not_applicable']);
        assert.equal(A.critMarkable[0].length, 0);
        assert.equal(A.scope[0], 0);
        applyDecisions(A, {});
        assert.deepEqual(plain(byNum('1.1').map(e => e.status)), ['non_compliant', 'non_compliant']);
        assert.equal(A.scope[0], 2);
    });
});

describe('conformity', () => {
    test('is not ready while a criterion is left to verify', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        const K = computeConformity(A);
        assert.equal(K.ready, false);
        assert.deepEqual(plain(K.undecided.map(ci => A.criteria[ci].number)), MANUAL);
        assert.deepEqual(plain(K.notAudited), [1]);
        assert.equal(buildStatement(A, statementForm(A, null, TODAY), TODAY), null);
    });

    test('counts a criterion failing on one page as failing for the site, and rounds the rates down', () => {
        const A = parseAudit(report([HOME, MISSING, CONTACT]));
        applyDecisions(A, decideAll('compliant'));
        const K = computeConformity(A);
        assert.equal(K.ready, true);
        assert.equal(K.compliant, 105);
        assert.equal(K.nonCompliant, 1);
        assert.equal(K.rate, 9905); // 105 / 106 = 99.0566…%
        assert.equal(K.average, 9905);
        assert.equal(K.level, 'partial');
        assert.deepEqual(plain(K.failing), [{ ci: 0, pages: [0, 2] }]);
    });

    test('computes the average over the pages and the level from the exact rate', () => {
        const HALF = auditedPage('https://www.example.com/half', '2026-10-09T10:45:00Z');
        // 53 of the automated / judgment criteria fail on this page only
        const failing = catalog.criteria.filter(c => c.method !== 'manual_required').slice(1, 54).map(c => c.number);
        HALF.criteria.forEach(c => { if (failing.includes(c.number)) c.status = 'non_compliant'; });
        const A = parseAudit(report([HOME, HALF]));
        applyDecisions(A, decideAll('not_applicable'));
        const K = computeConformity(A);
        const applicable = 106 - MANUAL.length;
        assert.equal(K.nonCompliant, 54);
        assert.equal(K.compliant, applicable - 54);
        assert.equal(K.rate, Math.floor(((applicable - 54) * 10000) / applicable));
        assert.equal(K.level, (applicable - 54) * 2 >= applicable ? 'partial' : 'none');
        const home = (applicable - 1) / applicable, half = (applicable - 54) / applicable;
        assert.equal(K.average, Math.floor(((home + half) / 2) * 10000 + 1e-7));
    });

    test('is fully compliant only at 100 %', () => {
        const A = parseAudit(report([HOME]));
        applyDecisions(A, { ...decideAll('compliant'), '1.1': 'compliant' });
        const K = computeConformity(A);
        assert.equal(K.rate, 10000);
        assert.equal(K.level, 'full');
    });
});

describe('accessibility statement', () => {
    const ready = pages => {
        const A = parseAudit(report(pages));
        applyDecisions(A, decideAll('compliant'));
        return A;
    };

    test('covers every criterion of the catalog with its official French wording', () => {
        assert.deepEqual(Object.keys(RGAA_FR.criteria), catalog.criteria.map(c => c.number));
        assert.equal(Object.keys(RGAA_FR.topics).length, new Set(catalog.criteria.map(c => c.topic)).size);
        assert.equal(RGAA_FR.criteria['1.1'], 'Chaque image porteuse d’information a-t-elle une alternative textuelle ?');
    });

    test('the form starts from the stored values, else from the report and today', () => {
        const A = parseAudit(report([HOME]));
        const fresh = statementForm(A, null, TODAY);
        assert.equal(fresh.lang, 'fr');
        assert.equal(fresh.date, TODAY);
        assert.equal(fresh.siteUrl, '');
        assert.equal(fresh.testEnv, 'Chromium 155.0.8059.12');
        assert.equal(fresh.tools, 'Playwright MCP 0.0.83\nClaude Code');
        const stored = statementForm(A, { lang: 'en', date: '', testEnv: '', entity: 'Commune' }, TODAY);
        assert.deepEqual([stored.lang, stored.date, stored.testEnv, stored.entity], ['en', TODAY, '', 'Commune']);
    });

    test('French: fills the template, lists the failures by topic with their pages, leaves out empty parts', () => {
        const A = ready([HOME, MISSING, CONTACT]);
        const md = buildStatement(A, statementForm(A, { planUrl: 'https://www.example.com/plan', planPeriod: '2025-2027' }, TODAY), TODAY);
        assert.match(md, /^# Déclaration d’accessibilité\n\n\[Nom de l’entité\] s’engage à rendre ses sites internet, intranet, extranet et ses progiciels accessibles conformément à l’article 47 de la loi n°2005-102 du 11 février 2005\.\n/);
        assert.match(md, /\n- Schéma pluriannuel de mise en accessibilité 2025-2027 <https:\/\/www\.example\.com\/plan>\.\n/);
        assert.match(md, /\nCette déclaration d’accessibilité s’applique à \[www\.nomdusite\.gouv\.fr\]\.\n/);
        assert.match(md, /\n\[Nom du site \(url du site\)\] est \*\*partiellement\*\* conforme avec le référentiel général d’amélioration de l’accessibilité \(RGAA\), version 4\.1\.2 en raison des non-conformités et des dérogations énumérées ci-dessous\.\n/);
        assert.match(md, /\n- 99,05% des critères du RGAA version 4\.1\.2 sont respectés ;\n- Le taux moyen de conformité du site s’élève à 99,05%\.\n/);
        assert.match(md, /\n### Non-conformités\n\n#### Images\n\n- Critère 1\.1 : Chaque image porteuse d’information a-t-elle une alternative textuelle \?\n {2}- <https:\/\/www\.example\.com\/>\n {2}- <https:\/\/www\.example\.com\/contact>\n/);
        assert.doesNotMatch(md, /Dérogations|Contenus non soumis/);
        assert.match(md, /\nCette déclaration a été établie le 28\/11\/2026\.\n\n### Technologies/);
        assert.match(md, /### Technologies utilisées pour la réalisation du site\n\n- \[à compléter\]\n/);
        assert.match(md, /### Environnement de test\n\nLes vérifications de restitution de contenus ont été réalisées sur la base de la combinaison fournie par la base de référence du RGAA, avec les versions suivantes :\n\n- Chromium 155\.0\.8059\.12\n/);
        // pages that could not be audited are left out
        assert.match(md, /### Pages du site ayant fait l’objet de la vérification de conformité\n\n- <https:\/\/www\.example\.com\/>\n- <https:\/\/www\.example\.com\/contact>\n\n## Retour/);
        assert.match(md, /\n- Envoyer un message \[url du formulaire en ligne\] ;\n- Contacter \[Nom de l’entité responsable du service en ligne et coordonnées\]\.\n/);
        assert.match(md, /- Envoyer un courrier par la poste \(gratuit, ne pas mettre de timbre\) :\\\n {2}Défenseur des droits\\\n {2}Libre réponse 71120\\\n {2}75342 Paris CEDEX 07\n$/);
    });

    test('French at 100 %: no reason clause and no non-accessible content section unless something is listed', () => {
        const A = parseAudit(report([HOME]));
        applyDecisions(A, { ...decideAll('compliant'), '1.1': 'compliant' });
        const form = statementForm(A, { siteName: 'Example', siteUrl: 'https://www.example.gouv.fr', updated: '2026-12-01' }, TODAY);
        const md = buildStatement(A, form, TODAY);
        assert.match(md, /\nExample \(<https:\/\/www\.example\.gouv\.fr>\) est \*\*totalement\*\* conforme avec le référentiel général d’amélioration de l’accessibilité \(RGAA\), version 4\.1\.2\.\n/);
        assert.doesNotMatch(md, /Contenus non accessibles/);
        assert.match(md, /\nElle a été mise à jour le 01\/12\/2026\.\n/);
        const withExemption = buildStatement(A, { ...form, exemptions: '- Archives PDF avant 2010\n\n' }, TODAY);
        assert.match(withExemption, /## Contenus non accessibles\n\n### Dérogations pour charge disproportionnée\n\n- Archives PDF avant 2010\n\n## Établissement/);
    });

    test('English: literal translation with the report titles', () => {
        const A = ready([HOME, CONTACT]);
        const md = buildStatement(A, statementForm(A, { lang: 'en', entity: 'Example', gridUrl: 'https://www.example.com/grid.ods' }, TODAY), TODAY);
        assert.match(md, /^# Accessibility statement\n\nExample is committed to making its websites/);
        assert.match(md, /\n\[Site name \(site URL\)\] is \*\*partially compliant\*\* with the référentiel général d’amélioration de l’accessibilité \(RGAA\), version 4\.1\.2, because of the non-conformities and exemptions listed below\.\n/);
        assert.match(md, /\n- 99\.05% of the criteria of RGAA version 4\.1\.2 are met;\n- The average compliance rate of the site is 99\.05%;\n- Access to the RGAA audit grid <https:\/\/www\.example\.com\/grid\.ods> to download the audit grid\.\n/);
        assert.match(md, /\n#### Images\n\n- Criterion 1\.1: Informative images have a text alternative\n/);
        assert.match(md, /\n- Send a letter by post \(free of charge, do not put a stamp\):\\\n {2}Défenseur des droits\\\n/);
    });

    test('names the file after the language, the published host and the statement date', () => {
        const A = parseAudit(report([HOME]));
        assert.equal(statementFileName(A, statementForm(A, null, TODAY)), 'declaration-accessibilite_www.example.com_2026-11-28.md');
        assert.equal(statementFileName(A, statementForm(A, { lang: 'en', siteUrl: 'www.example.gouv.fr' }, TODAY)), 'accessibility-statement_www.example.gouv.fr_2026-11-28.md');
    });
});
