import { writeFileSync } from 'node:fs';
import { renderClassRulesCopybook } from '../dms/classification-rules.ts';

const target = 'services/cobol-ledger/copybooks/CLASSRULES.cpy';
writeFileSync(target, renderClassRulesCopybook(), 'utf8');
console.log(`Wrote ${target}`);
