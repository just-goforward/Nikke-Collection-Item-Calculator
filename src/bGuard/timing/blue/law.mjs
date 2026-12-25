import {getCertifiedLawDistribution} from '../../../../shared/certifiedSupplyLaws.ts';
import {EDGES} from '../../../certified/game.ts';
const exact=[];
for(let i=0;i<5;i++){
 const rows=getCertifiedLawDistribution(i<4?{lawId:'dispatch-board-v1',count:1}:{lawId:'box-ii-v1',count:5},i<4?i:0);
 exact.push(String(rows.length));
 for(const {pieces,mass} of rows)exact.push([...pieces,mass.n*(2n**35n)/mass.d].join(' '));
}
for(let s=0;s<600;s++)for(const e of EDGES[s])exact.push(e.join(' '));
console.log(exact.join('\n'));
