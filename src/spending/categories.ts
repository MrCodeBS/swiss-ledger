export type SpendingCategory =
    | 'GROCERIES' | 'EATING_OUT' | 'HOUSING' | 'UTILITIES' | 'INSURANCE' | 'HEALTH' | 'TRANSPORT'
    | 'SHOPPING' | 'LEISURE' | 'TAXES' | 'CARD' | 'CASH' | 'OTHER';

/** The first match counts, so narrow words come before broad ones. */
const RULES: Array<[SpendingCategory, RegExp]> = [
    ['TAXES', /steueramt|steuerverwaltung|\bsteuern?\b|bundessteuer/i],
    ['INSURANCE', /versicherung|krankenkasse|helsana|swica|\bcss\b|sanitas|concordia|visana|assura|\baxa\b|mobiliar|\ballianz\b|generali|prämienrechnung|insurance/i],
    ['HOUSING', /\bmiete\b|\bmietzins\b|wincasa|\blivit\b|immobilien|liegenschaft|hypothek|nebenkosten|\brent\b/i],
    ['UTILITIES', /elektrizitätswerk|elektra|\bewz\b|\bekz\b|\bbkw\b|stromrechnung|energie|swisscom|sunrise|\bsalt\b|\bwingo\b|\byallo\b|serafe|internet/i],
    ['HEALTH', /apotheke|amavita|sunstore|\barzt|praxis|zahnarzt|spital|physio|drogerie|pharmacy|optik/i],
    ['EATING_OUT', /restaurant|pizzeria|\bcaf[eé]\b|\bbar\b|takeaway|imbiss|mcdonald|burger king|starbucks|uber ?eats|just eat|\beat\.ch|kebab|mensa/i],
    ['GROCERIES', /\bcoop\b|\bmigros\b(?! bank)|\bdenner\b|\baldi\b|\blidl\b|\bvolg\b|\bspar\b|bäckerei|metzgerei|supermarkt|lebensmittel/i],
    ['TRANSPORT', /\bsbb\b|\bcff\b|\bffs\b|\bzvv\b|\bvbz\b|\bbls\b|postauto|parking|parkhaus|tankstelle|\bshell\b|\bavia\b|\bsocar\b|\btamoil\b|\buber\b|\btaxi\b|\btcs\b|fahrschule|strassenverkehrsamt/i],
    ['SHOPPING', /digitec|galaxus|zalando|amazon|\bikea\b|\bmanor\b|h&m|\bzara\b|decathlon|interdiscount|mediamarkt|ricardo|temu|aliexpress/i],
    ['LEISURE', /netflix|spotify|disney|\bsteam\b|playstation|nintendo|kino|theater|museum|fitness|ticketcorner|hotel|booking\.com|airbnb|\bswiss air|easyjet/i],
    ['CARD', /payment to card|zahlung an karte|viseca|swisscard|cembra|cornèr|corner card|american express|kreditkarte|credit card|mastercard|\bvisa\b/i],
    ['CASH', /bancomat|\bpostomat\b|bargeld|barbezug|geldautomat|\batm\b|cash withdrawal/i],
];

const find = (text: string | null) => (text ? RULES.find(([, words]) => words.test(text.normalize('NFC')))?.[0] : undefined);

/** What a payment was for, judged by who was paid and only then by the text. */
export function spendingCategory(counterparty: string | null, text: string | null): SpendingCategory {
    return find(counterparty) ?? find(text) ?? 'OTHER';
}
