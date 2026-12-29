import type { DmsDocType } from './vault.ts';

/**
 * Single source of truth for document classification. The GnuCOBOL copybook
 * CLASSRULES.cpy is generated from these tables (npm run gen:cobol-rules), and
 * a test fails when the two differ.
 *
 * Keywords match against a normalized corpus: ASCII upper case, umlauts folded
 * (AE/OE/UE), every other character run replaced by "_". A leading or trailing
 * "_" in a keyword therefore means "word boundary".
 */
export interface CategoryRule {
    type: DmsDocType;
    /** Each group adds its weight once, however many of its keywords occur. */
    groups: ReadonlyArray<{ weight: number; keywords: readonly string[] }>;
}

export const CATEGORY_RULES: readonly CategoryRule[] = [
    {
        type: 'TAX',
        groups: [
            {
                weight: 4,
                keywords: [
                    'STEUERERKL', 'STEUERAMT', 'STEUERRECHNUNG', 'VERANLAGUNGSVERFUEGUNG', 'QUELLENSTEUER',
                    'BUNDESSTEUER', 'SAEULE_3A', 'LOHNAUSWEIS', 'DECLARATION_D_IMPOT', 'TAX_RETURN', 'TAX_ASSESSMENT',
                ],
            },
            { weight: 2, keywords: ['_STEUERN_', '_IMPOT', '_TAX_'] },
        ],
    },
    {
        type: 'CERTIFICATE',
        groups: [
            {
                weight: 4,
                keywords: [
                    'ARBEITSZEUGNIS', 'ZWISCHENZEUGNIS', 'ARBEITSBESTAETIGUNG', 'FAEHIGKEITSZEUGNIS', 'SCHULZEUGNIS',
                    'NOTENAUSWEIS', 'KURSBESTAETIGUNG', 'TEILNAHMEBESTAETIGUNG', 'CERTIFICAT_DE_TRAVAIL',
                    'CERTIFICATE_OF_COMPLETION',
                ],
            },
            { weight: 2, keywords: ['_ZERTIFIKAT_', '_CERTIFICATE_', '_CERTIFICAT_', '_DIPLOM_', '_DIPLOMA_', '_ZEUGNIS_'] },
            {
                weight: 2,
                keywords: [
                    '_ERFOLGREICH_ABGESCHLOSSEN_', '_ERFOLGREICH_ABSOLVIERT_', '_ERFOLGREICH_BESTANDEN_',
                    '_ERFOLGREICH_TEILGENOMMEN_', '_PRUEFUNG_BESTANDEN_', 'SUCCESSFULLY_COMPLETED',
                ],
            },
        ],
    },
    {
        // Statutes mention contracts, authorities and much more, so company
        // papers need several groups to outweigh those words.
        type: 'COMPANY',
        groups: [
            {
                weight: 4,
                keywords: [
                    '_STATUTEN_', 'GRUENDUNGSPROTOKOLL', 'GRUENDUNGSURKUNDE', 'GRUENDUNGSVERSAMMLUNG',
                    'HANDELSREGISTERAUSZUG', '_AUSZUG_AUS_DEM_HANDELSREG', 'GESELLSCHAFTSVERTRAG',
                    'ARTICLES_OF_ASSOCIATION', '_AKTIENBUCH_', '_ANTEILBUCH_',
                ],
            },
            {
                weight: 2,
                keywords: [
                    '_OEFFENTLICHE_URKUNDE_', 'STAMMKAPITAL', 'STAMMANTEIL', 'NAMENAKTIEN', 'INHABERAKTIEN',
                    'GESELLSCHAFTERVERSAMMLUNG',
                ],
            },
            { weight: 2, keywords: ['GRUENDUNGSAKT', '_GRUENDERIN', 'REVISIONSSTELLE', '_OPTING_OUT_'] },
        ],
    },
    {
        type: 'GOVERNMENT',
        groups: [
            {
                weight: 4,
                keywords: [
                    'STRASSENVERKEHRSAMT', 'BETREIBUNGSAMT', 'EINWOHNERKONTROLLE', 'STADTVERWALTUNG', 'GEMEINDE',
                    'MIGRATIONSAMT', '_STAATSSEKRETARIAT_', 'AUSLAENDERAUSWEIS', 'AUSGLEICHSKASSE', 'BUNDESAMT',
                ],
            },
            {
                weight: 2,
                keywords: [
                    '_VERFUEGUNG_VOM_', '_VERFUEGUNG_NR_', '_AMTLICH', 'BUSSENBESCHEID', 'VORLADUNG', 'BEHOERDE', '_KANTON_',
                ],
            },
        ],
    },
    {
        type: 'HEALTH',
        groups: [
            {
                weight: 4,
                keywords: [
                    '_ARZT', 'ZAHNARZT', '_SPITAL', 'UNIVERSITAETSSPITAL', 'KLINIK', 'APOTHEKE', 'LABORBERICHT',
                    '_BEFUND', '_REZEPT_', '_BEHANDLUNG', 'RUECKFORDERUNGSBELEG', 'ARZTZEUGNIS', '_AERZTLICHES_ZEUGNIS_',
                ],
            },
            { weight: 2, keywords: ['_PATIENT', 'MEDIZIN', 'DIAGNOS'] },
        ],
    },
    {
        type: 'INSURANCE',
        groups: [
            {
                weight: 4,
                keywords: [
                    'KRANKENKASSE', 'PRAEMIENRECHNUNG', 'VERSICHERUNG', '_POLICE_', 'LEISTUNGSABRECHNUNG',
                    'SCHADENFALL', 'SELBSTBEHALT', 'FRANCHISE', 'HAFTPFLICHT', 'HAUSRAT',
                ],
            },
            // A policy that covers the dentist is still a policy.
            { weight: 5, keywords: ['VERSICHERUNGSPOLICE', 'POLICE_GRUNDVERSICHERUNG', 'POLICE_ZUSATZVERSICHERUNG'] },
            { weight: 2, keywords: ['_ASSURANCE', '_INSURANCE_', '_POLICY_'] },
        ],
    },
    {
        type: 'HOUSING',
        groups: [
            {
                weight: 4,
                keywords: [
                    'MIETVERTRAG', 'MIETWOHNUNG', 'MIETZINS', 'NEBENKOSTENABRECHNUNG', 'HEIZKOSTEN', 'HAUSVERWALTUNG',
                    'WOHNUNGSUEBERGABE', '_KAUTION', '_WINCASA_', '_LIVIT_',
                ],
            },
            { weight: 2, keywords: ['_MIETE_', '_LOYER_', '_RENT_', '_NEBENKOSTEN_'] },
        ],
    },
    {
        type: 'UTILITIES',
        groups: [
            {
                weight: 4,
                keywords: [
                    'STROMRECHNUNG', 'WASSERRECHNUNG', 'GASRECHNUNG', 'FERNWAERME', '_EWZ_', '_SWISSCOM_', '_SUNRISE_',
                    '_SALT_', '_SERAFE_', 'MOBILFUNK', 'INTERNETABO',
                ],
            },
            { weight: 2, keywords: ['ENERGIE', 'ELEKTRIZIT', 'TELECOM', '_KWH_'] },
        ],
    },
    {
        type: 'EMPLOYMENT',
        groups: [
            // A CV mentions every trade its owner has worked in.
            { weight: 9, keywords: ['LEBENSLAUF', 'CURRICULUM_VITAE', '_CV_'] },
            {
                weight: 4,
                keywords: [
                    'LOHNABRECHNUNG', 'ARBEITSVERTRAG', 'LOHNZAHLUNG', '_SALAER', '_GEHALT_',
                    'GEHALTSABRECHNUNG', 'FERIENSALDO', 'BONUSVEREINBARUNG', '_PAYSLIP_', 'EMPLOYMENT_CONTRACT',
                ],
            },
            { weight: 2, keywords: ['ARBEITGEBER', '_MITARBEITER', 'KUENDIGUNGSFRIST'] },
        ],
    },
    {
        type: 'BANK_STMT',
        groups: [
            {
                weight: 4,
                keywords: [
                    'KONTOAUSZUG', 'SALDOAUSWEIS', 'ZINSBESCHEINIGUNG', 'VERMOEGENSAUSWEIS', 'BANK_STATEMENT',
                    'RELEVE_DE_COMPTE', 'E_DOKUMENT_BELEG',
                ],
            },
            { weight: 2, keywords: ['KONTOSTAND', 'BUCHUNGSDATUM', 'VALUTADATUM'] },
            // A card bill names shops, insurers and phone companies. None of them may decide where it goes.
            { weight: 9, keywords: ['KARTENABRECHNUNG', 'KARTENRECHNUNG', 'CREDIT_CARD_STATEMENT'] },
            { weight: 5, keywords: ['_SWISSCARD_', '_VISECA_', '_CEMBRA_', '_CORNERCARD_'] },
            { weight: 4, keywords: ['TRANSAKTIONSDATUM', '_NEW_TRANSACTIONS_', '_NEUE_TRANSAKTIONEN_', 'KARTENNUMMER', 'KARTENKONTO', 'KREDITLIMITE', 'KARTENLIMITE'] },
        ],
    },
    {
        type: 'CONTRACT',
        groups: [
            {
                weight: 4,
                keywords: [
                    '_VERTRAG_', '_KUENDIGUNG_', 'VEREINBARUNG_', '_AGB_', 'VOLLMACHT', '_NACHTRAG_',
                    'VERTRAGSBESTAETIGUNG', '_CONTRACT_', '_AGREEMENT_', 'TERMINATION_NOTICE',
                ],
            },
            { weight: 2, keywords: ['UNTERSCHRIFT', 'LAUFZEIT', 'VERTRAGSNUMMER'] },
        ],
    },
    {
        type: 'RECEIPT',
        groups: [
            {
                weight: 3,
                keywords: [
                    'QUITTUNG', 'KASSENBON', 'KASSENZETTEL', 'KAUFBELEG', '_BELEG_', '_EINKAUF_', 'DEBITKARTE',
                    'KREDITKARTE', '_RECEIPT_', '_TICKET_', '_BILLETT', '_SBB_',
                ],
            },
        ],
    },
    {
        type: 'INVOICE',
        groups: [
            {
                weight: 3,
                keywords: [
                    '_RECHNUNG_', '_FACTURE_', '_INVOICE_', '_ZAHLBAR_BIS_', 'ZAHLUNGSFRIST', 'RECHNUNGSNUMMER',
                    '_MWST', '_VAT_', '_QRR_',
                ],
            },
        ],
    },
];

export const TAG_RULES: ReadonlyArray<{ tag: string; keywords: readonly string[] }> = [
    {
        tag: 'tax-deductible',
        keywords: [
            'STEUERERKL', 'SAEULE_3A', '_SPENDE', 'KRANKENKASSE', '_WEITERBILDUNG', 'BERUFSAUSLAGEN',
            '_TAX_DEDUCTIBLE_', 'ABZUGSFAEHIG',
        ],
    },
    {
        tag: 'action-required',
        keywords: [
            '_FRIST_', '_ZAHLBAR_BIS_', '_MAHNUNG', '_FAELLIG', '_EINREICHEN_BIS_', '_DUE_BY_', '_DEADLINE_',
            '_ACTION_REQUIRED_', '_BITTE_BEZAHLEN_',
        ],
    },
    { tag: 'cancellation', keywords: ['_KUENDIGUNG_', '_TERMINATION_'] },
];

export interface KnownSender {
    name: string;
    keywords: readonly string[];
    defaultType: DmsDocType;
}

export const KNOWN_SENDERS: readonly KnownSender[] = [
    { name: 'Steueramt', keywords: ['_STEUERAMT_'], defaultType: 'TAX' },
    { name: 'Gemeinde', keywords: ['_GEMEINDE_', '_STADTVERWALTUNG_', '_EINWOHNERKONTROLLE_'], defaultType: 'GOVERNMENT' },
    { name: 'Strassenverkehrsamt', keywords: ['_STRASSENVERKEHRSAMT_'], defaultType: 'GOVERNMENT' },
    { name: 'Betreibungsamt', keywords: ['_BETREIBUNGSAMT_'], defaultType: 'GOVERNMENT' },
    { name: 'Helsana Versicherungen AG', keywords: ['_HELSANA_'], defaultType: 'INSURANCE' },
    { name: 'SWICA Gesundheitsorganisation', keywords: ['_SWICA_'], defaultType: 'INSURANCE' },
    { name: 'Sanitas Krankenversicherung', keywords: ['_SANITAS_'], defaultType: 'INSURANCE' },
    { name: 'CSS Versicherung', keywords: ['_CSS_'], defaultType: 'INSURANCE' },
    { name: 'AXA Versicherungen AG', keywords: ['_AXA_'], defaultType: 'INSURANCE' },
    { name: 'Die Mobiliar', keywords: ['_MOBILIAR_'], defaultType: 'INSURANCE' },
    { name: 'EWZ Elektrizitätswerk', keywords: ['_EWZ_', 'ELEKTRIZITAETSWERK'], defaultType: 'UTILITIES' },
    { name: 'Swisscom (Schweiz) AG', keywords: ['_SWISSCOM_'], defaultType: 'UTILITIES' },
    { name: 'Sunrise GmbH', keywords: ['_SUNRISE_'], defaultType: 'UTILITIES' },
    { name: 'Salt Mobile SA', keywords: ['_SALT_'], defaultType: 'UTILITIES' },
    { name: 'Serafe AG', keywords: ['_SERAFE_'], defaultType: 'UTILITIES' },
    { name: 'Wincasa AG', keywords: ['_WINCASA_'], defaultType: 'HOUSING' },
    { name: 'Livit AG', keywords: ['_LIVIT_'], defaultType: 'HOUSING' },
    { name: 'Zürcher Kantonalbank', keywords: ['_ZUERCHER_KANTONALBANK_', '_ZKB_'], defaultType: 'BANK_STMT' },
    { name: 'UBS Switzerland AG', keywords: ['_UBS_'], defaultType: 'BANK_STMT' },
    { name: 'PostFinance AG', keywords: ['_POSTFINANCE_'], defaultType: 'BANK_STMT' },
    { name: 'Raiffeisen Schweiz', keywords: ['_RAIFFEISEN_'], defaultType: 'BANK_STMT' },
    { name: 'Valiant Bank AG', keywords: ['_VALIANT_'], defaultType: 'BANK_STMT' },
    { name: 'Migros Bank AG', keywords: ['_MIGROS_BANK_'], defaultType: 'BANK_STMT' },
    { name: 'SBB CFF FFS', keywords: ['_SBB_', '_CFF_', '_FFS_'], defaultType: 'RECEIPT' },
    { name: 'Coop Genossenschaft', keywords: ['_COOP_'], defaultType: 'RECEIPT' },
    { name: 'Migros Genossenschaft', keywords: ['_MIGROS_'], defaultType: 'RECEIPT' },
    { name: 'Digitec Galaxus AG', keywords: ['_DIGITEC_', '_GALAXUS_'], defaultType: 'INVOICE' },
    { name: 'Helvetia', keywords: ['_HELVETIA_'], defaultType: 'INSURANCE' },
];

const MAX_WORD_LENGTH = 200;

export function foldAscii(input: string): string {
    return input
        .normalize('NFC')
        .replaceAll('ä', 'ae')
        .replaceAll('ö', 'oe')
        .replaceAll('ü', 'ue')
        .replaceAll('Ä', 'Ae')
        .replaceAll('Ö', 'Oe')
        .replaceAll('Ü', 'Ue')
        .replaceAll('ß', 'ss')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '');
}

export function toCorpusWords(input: string): string[] {
    return (foldAscii(input).toUpperCase().match(/[A-Z0-9]+/g) ?? []).map((w) => w.slice(0, MAX_WORD_LENGTH));
}

export function toCorpus(words: readonly string[]): string {
    return `_${words.join('_')}_`;
}

export function containsAny(corpus: string, keywords: readonly string[]): boolean {
    return keywords.some((k) => corpus.includes(k));
}

export function scoreCategory(corpus: string, hint?: DmsDocType): DmsDocType {
    let bestType: DmsDocType = hint ?? 'LETTER';
    let bestScore = hint ? 1 : 0;
    for (const rule of CATEGORY_RULES) {
        let score = 0;
        for (const group of rule.groups) {
            if (containsAny(corpus, group.keywords)) score += group.weight;
        }
        if (score > bestScore) {
            bestScore = score;
            bestType = rule.type;
        }
    }
    return bestType;
}

function cell(value: string, width: number): string {
    if (!/^[\x20-\x7e]*$/.test(value) || value.includes('"') || value.length > width) {
        throw new Error(`Value does not fit PIC X(${width}): ${value}`);
    }
    return value.padEnd(width, ' ');
}

function renderTable(prefix: string, rows: readonly string[], columns: readonly string[]): string[] {
    const width = rows[0].length;
    return [
        `01 ${prefix}-COUNT PIC 9(04) COMP VALUE ${rows.length}.`,
        `01 ${prefix}-DATA.`,
        ...rows.map((r) => `   05 FILLER PIC X(${width}) VALUE "${r}".`),
        `01 ${prefix}-TABLE REDEFINES ${prefix}-DATA.`,
        `   05 ${prefix}-ENTRY OCCURS ${rows.length} TIMES.`,
        ...columns.map((c) => `      10 ${c}.`),
    ];
}

/** Renders services/cobol-ledger/copybooks/CLASSRULES.cpy. */
export function renderClassRulesCopybook(): string {
    const rules = CATEGORY_RULES.flatMap((r) =>
        r.groups.flatMap((g) => g.keywords.map((k) => cell(r.type, 12) + cell(String(g.weight), 1) + cell(k, 27))),
    );
    const tags = TAG_RULES.flatMap((t) => t.keywords.map((k) => cell(t.tag, 16) + cell(k, 24)));
    const senders = KNOWN_SENDERS.flatMap((s) => s.keywords.map((k) => cell(k, 24) + cell(foldAscii(s.name), 32)));
    return `${[
        '*> GENERATED from src/dms/classification-rules.ts by: npm run gen:cobol-rules',
        '*> Do not edit by hand. "_" marks a word boundary in the normalized corpus.',
        ...renderTable('CX-RULE', rules, ['CX-RULE-CATEGORY PIC X(12)', 'CX-RULE-WEIGHT PIC 9(01)', 'CX-RULE-KEYWORD PIC X(27)']),
        '',
        ...renderTable('CX-TAG', tags, ['CX-TAG-NAME PIC X(16)', 'CX-TAG-KEYWORD PIC X(24)']),
        '',
        ...renderTable('CX-SENDER', senders, ['CX-SENDER-KEYWORD PIC X(24)', 'CX-SENDER-NAME PIC X(32)']),
    ].join('\n')}\n`;
}
