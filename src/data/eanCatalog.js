// Catalogo oficial de EANs: MULTILAB MARCAS (67 SKUs) + EMS MARCAS (74 SKUs)

const RAW_MULTILAB = [
  ['Aleradina 0.5mg/ml Xarope Frasco 60ml', '7895296446235'],
  ['Ampicilab 500mg 10 Capsulas', '7896004780016'],
  ['Antivirax 10g Creme Bisnaga', '7896004714301'],
  ['Aremaz 7mg/ml Solucao Oral Frasco 100ml', '7896004785127'],
  ['Benectrin Suspensao Frasco 100ml', '7896004813172'],
  ['Benevran 2 Blisters x 10 Drageas', '7896004800400'],
  ['Buprovil 100mg/ml Gotas Frasco 20ml', '7895296450010'],
  ['Buprovil 300mg 20 Comprimidos', '7896472513284'],
  ['Buprovil 50mg/ml Gotas Frasco 30ml', '7895296450027'],
  ['Buprovil 600mg 20 Comprimidos', '7896472513307'],
  ['Buprovil 600mg 30 Comprimidos', '7896472502776'],
  ['Cardbet 12.5mg 30 Comprimidos', '7895296261012'],
  ['Cardbet 25mg 30 Comprimidos', '7895296261029'],
  ['Cardbet 6.25mg 30 Comprimidos', '7895296261043'],
  ['Cedroxil 500mg Caixa 8 Capsulas', '7896004718309'],
  ['Cefagel 500mg 10 Capsulas', '7896472502943'],
  ['Ciclatry 500mg 14 Comprimidos', '7896004777757'],
  ['Clindella 2.5mg 30 Comprimidos', '7895296263016'],
  ['Cortitop 1mg/g Creme Bisnaga 10g', '7896004782560'],
  ['Diazepam 5mg 30 Comprimidos', '7895296411011'],
  ['Digesigma 4mg/ml Gotas Frasco 20ml', '7895296421010'],
  ['Dorsanol 200mg/ml Frasco 15ml', '7896004778129'],
  ['Dorspan Composto Gotas Fr C/20ml', '7896004706221'],
  ['Droxy 25mg 30 Comprimidos', '7895296277013'],
  ['Emscort 30g Creme Bisnaga', '7896004704135'],
  ['Esop 20mg 28 Comprimidos', '7895296128124'],
  ['Fucsia Fem 3+0.03mg 21 Comprimidos', '7895296353014'],
  ['Funok 100mg 15 Capsulas', '7895296444187'],
  ['Inalide 64mcg Spray Nasal 120 Doses', '7896004765709'],
  ['Keltrina Plus 5% Frasco 60ml', '7896472502745'],
  ['Lipistatina 40mg 30 Comprimidos', '7896004736884'],
  ['Micostalab Creme Bisnaga 60g + 14 Aplicadores', '7896472516377'],
  ['Micostalab Suspensao Oral Frasco 50ml', '7896004782867'],
  ['Motiridona 10mg 30 Comprimidos', '7895296259019'],
  ['Multipiral 50mg/100ml', '7896472521760'],
  ['Naratano 2.5mg 4 Comprimidos', '7895296449809'],
  ['Nimesilam Caixa 12 Comprimidos', '7896004738727'],
  ['Nimesilam Frasco 15ml Gotas', '7896004738734'],
  ['Nociclin Caixa 21 Comprimidos', '7896004714196'],
  ['Ocylin 500mg 21 Capsulas', '7896004785622'],
  ['Otomixyn Gotas Fr C/5ml', '7896004707600'],
  ['Perlumes 150mg Injetavel 1 Ampola 1ml', '7895296254014'],
  ['Policlavumoxil 500mg 3Blt C/6 Comp Rev', '7896004703701'],
  ['Policlavumoxil BD 875+125mg 2Bl/7C Rev', '7896004737751'],
  ['Policlavumoxil BD Susp 400mg Fr C/70ml', '7896004704487'],
  ['Predinis 20mg Caixa 10 Comprimidos', '7896004703831'],
  ['Predsigma 20mg 10 Comprimidos', '7895296282017'],
  ['Predsigma 3mg/ml Frasco 60ml', '7895296288026'],
  ['Previane 0.075+0.020mg Caixa 21 Comprimidos Revestidos', '7896004707846'],
  ['Previane 0.075+0.020mg Caixa 63 Comprimidos Revestidos', '7896004818993'],
  ['Repopil 35 2+0.035mg Caixa 21 Comprimidos Revestidos', '7896004703954'],
  ['Repopil 35 2+0.035mg Caixa 63 Comprimidos Revestidos', '7896004734026'],
  ['Resfegripe 20 Capsulas', '7896472520206'],
  ['Resfegripe 200 Capsulas', '7896472520213'],
  ['Rifasan 10mg/ml Spray Frasco 20ml', '7896004705156'],
  ['Rosustatin 10mg 30 Comprimidos', '7895296096157'],
  ['Simeticona 125mg 10 Capsulas Moles', '7896472519163'],
  ['Simeticona 75mg/ml Frasco 15ml', '7896472519156'],
  ['Somaflex Ap 10 Comprimidos de Liberacao Lenta', '7895296275019'],
  ['Spectolab Xarope Infantil Frasco 120ml', '7896472508211'],
  ['Tavaflox 750mg 1 Blister x 5 Comprimidos Revestidos', '7896472521913'],
  ['Tavaflox 750mg 1 Blister x 7 Comprimidos Revestidos', '7896472521920'],
  ['Todoc 400mg Caixa 10 Comprimidos Revestidos', '7896004760063'],
  ['Torvilip 10mg 30 Comprimidos', '7895296272025'],
  ['Volig 4mg Caixa 10 Comprimidos Orodispersiveis', '7896004774909'],
  ['Volig 8mg Caixa 10 Comprimidos Orodispersiveis', '7896004774947'],
  ['Xaqueliv 12 Comprimidos', '7896004791081'],
];

const RAW_EMS_MARCAS = [
  ['A saude da mulher solucao oral 150mL EMS', '7896004817477'],
  ['Allexofedrin 120mg 10 comprimidos revestidos EMS', '7896004768588'],
  ['Allexofedrin 180mg 10 comprimidos revestidos EMS', '7896004768571'],
  ['Allexofedrin D 60mg + 120mg 10 comprimidos revestidos EMS', '7896004705408'],
  ['Allexofedrin pediatrico 6mg/mL suspensao oral 150mL EMS', '7896004770901'],
  ['Allexofedrin pediatrico 6mg/mL suspensao oral 60mL EMS', '7896004770895'],
  ['Apevitin BC 4mg 240mL xarope EMS', '7896004700502'],
  ['Benziflex lis 125+5mg 15 comprimidos revestidos EMS', '7896004753218'],
  ['Benziflex lis 125+5mg 30 comprimidos revestidos EMS', '7896004769639'],
  ['Bisuran 0.8mg/mL xarope 120mL EMS', '7896004720609'],
  ['Alkagel 6%+4% suspensao oral 240mL sabor menta EMS', '7896004741963'],
  ['Alkagel 6%+4% suspensao oral 240mL sabor morango EMS', '7896004741970'],
  ['Bisuran 1.6mg/mL xarope 120mL EMS', '7896004733784'],
  ['Celergin 0.4+0.05mg/mL xarope 120mL framboesa EMS', '7896004706764'],
  ['Celergin 2mg+0.25mg 20 comprimidos EMS', '7896004706573'],
  ['Clope 3.54mg/mL xarope 120mL EMS', '7896004770222'],
  ['Complexo B 12 XPE xarope 120mL EMS', '7896004772318'],
  ['Complexo B 100 comprimidos revestidos EMS', '7896004772301'],
  ['Complexo B12 20 comprimidos revestidos EMS', '7896004772325'],
  ['Cystex 24 comprimidos revestidos EMS', '7896004801216'],
  ['Cicatenol Derma 60g EMS', '7896004754802'],
  ['Cloratadd 1mg/mL xarope 100mL EMS', '7896004704265'],
  ['Destadin 0.5mg/mL xarope 60mL EMS', '7896004726687'],
  ['Dimetiliv Max 125mg 10 capsulas gelatinosas moles EMS', '7896004705446'],
  ['Emsexpector solucao oral 120mL EMS', '7896004727806'],
  ['Endcoff 12 pastilhas sabor mel e limao EMS', '7896004702322'],
  ['Endcoff 12 pastilhas sabor menta EMS', '7896004702346'],
  ['Expectuss 3mg/mL xarope 100mL EMS', '7896004805368'],
  ['Expectuss 6mg/mL xarope 100mL EMS', '7896004705743'],
  ['Fluiteina 600mg granulado 16 envelopes de 5g EMS', '7896004738376'],
  ['Folifolin 5mg 30 comprimidos EMS', '7896004726700'],
  ['Gerovital 30 capsulas gelatinosas moles EMS', '7896004770185'],
  ['Diovases 500mg 30 comprimidos revestidos EMS', '7896004756301'],
  ['Diovases 500mg 60 comprimidos revestidos EMS', '7896004756318'],
  ['Fluiteina 20mg/mL xarope 120mL EMS', '7896004726472'],
  ['Gerovital 60 capsulas gelatinosas moles EMS', '7896004717999'],
  ['Ibuliv 400mg 8 capsulas moles EMS', '7896004746012'],
  ['Infralax 30 comprimidos EMS', '7896004705682'],
  ['Infralax 15 comprimidos EMS', '7896004727158'],
  ['Infralax 200 comprimidos EMS', '7896004755502'],
  ['Naridrin 0.5 solucao nasal 15mL EMS', '7896004803463'],
  ['Naridrin 1 solucao nasal 15mL EMS', '7896004803456'],
  ['Naridrin 1 solucao nasal 30mL EMS', '7896004714578'],
  ['Naridrin Alto Volume 30 envelopes + frasco aplicador 240mL EMS', '7896004788371'],
  ['Glicerin supositorio infantil 1 unidade EMS', '7896004702742'],
  ['Naratrin 2.5mg 4 comprimidos revestidos EMS', '7896004787701'],
  ['Naridrin Alto Volume 30 envelopes refil EMS', '7896004788388'],
  ['Naridrin Aqua 9mg/mL spray 50mL EMS', '7896004742847'],
  ['Naridrin H 30mg/mL frasco 60mL EMS', '7896004721583'],
  ['Secrelise xarope 120mL caramelo e framboesa EMS', '7896004776804'],
  ['Sominex Composto 20 comprimidos EMS', '7896004774107'],
  ['Sominex Composto 60 comprimidos revestidos EMS', '7896004794082'],
  ['Naridrin Jet 9mg/mL frasco 100mL EMS', '7896004757933'],
  ['Normolax 667mg/mL 120mL sem sabor EMS', '7896004779072'],
  ['Normolax 667mg/mL 120mL ameixa EMS', '7896004768489'],
  ['Normolax 667mg/mL 120mL frutas EMS', '7896004768496'],
  ['Pomaglos creme protetor infantil amendoas 45g EMS', '7896004742946'],
  ['Sominex melatonina sleep fast 120 comprimidos orodispersiveis EMS', '7896004781822'],
  ['Sominex melatonina sleep fast 150 comprimidos orodispersiveis EMS', '7896004781839'],
  ['Suplevit mulher vitamina 60 capsulas gelatinosas EMS', '7896004755465'],
  ['Sominex melatonina sleep fast 30mL gotas EMS', '7896004781808'],
  ['Sominex melatonina sleep fast 60 comprimidos orodispersiveis EMS', '7896004781815'],
  ['Suplevit A-Z 60 comprimidos EMS', '7896004775258'],
  ['Suplevit A-Z mulher 60 comprimidos EMS', '7896004775227'],
  ['Suplevit cabelos e unhas 30 capsulas EMS', '7896004775272'],
  ['Suplevit cabelos e unhas 60 capsulas EMS', '7896004775289'],
  ['Suplevit kids ABCD 240mL laranja EMS', '7896004775197'],
  ['Suplevit kids ABCD 240mL tutti-frutti EMS', '7896004775203'],
  ['Suplevit Kids 120mL xarope infantil baunilha EMS', '7896004755595'],
  ['Suplevit mulher vitamina 30 capsulas gelatinosas EMS', '7896004755458'],
  ['Ultrimax Ureia 0.03 Infantil locao 150mL EMS', '7898656151428'],
  ['Vitafer sulfato ferroso 109mg 50 comprimidos EMS', '7896004712857'],
  ['Ultrimax Ureia 0.1 creme hidratante 60g EMS', '7898656151435'],
  ['Ultrimax Ureia 0.1 locao hidratante 150mL EMS', '7898656151411'],
];

const ALL_ENTRIES = [
  ...RAW_MULTILAB.map(([produto, ean]) => ({ produto, ean, laboratorio: 'MULTILAB', destino: 'MERCADO_FARMA' })),
  ...RAW_EMS_MARCAS.map(([produto, ean]) => ({ produto, ean, laboratorio: 'EMSMARCAS', destino: 'MERCADO_FARMA' })),
];

const BY_EAN = new Map(ALL_ENTRIES.map((e) => [e.ean, e]));

function norm(s) {
  return (s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/(\d)([A-Z])/g, '$1 $2')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findByEan(ean) {
  const digits = String(ean || '').replace(/\D/g, '');
  if (digits.length !== 13) return null;
  return BY_EAN.get(digits) || null;
}

/**
 * Tenta encontrar o EAN exato na planilha oficial de EMS Marcas / Multilab
 * quando o termo de busca casa com apenas 1 SKU inequivoco.
 */
export function findExactEanForMercadoFarmaTerm(termoBusca, laboratorio = '') {
  const wanted = norm(termoBusca);
  if (!wanted) return null;

  const wantedWords = wanted.split(' ').filter(Boolean);
  const baseWord = wantedWords.find((w) => w.length >= 3 && !/^\d+$/.test(w)) || wantedWords[0];
  if (!baseWord) return null;

  const pool = laboratorio
    ? ALL_ENTRIES.filter((e) => e.laboratorio === laboratorio)
    : ALL_ENTRIES;

  const matches = pool.filter((entry) => {
    const cand = norm(entry.produto);
    if (!cand.includes(baseWord)) return false;

    for (const letter of ['D', 'H']) {
      const re = new RegExp(`\\b${letter}\\b`);
      if (re.test(wanted) !== re.test(cand)) return false;
    }

    const wantedNums = wantedWords.filter((w) => /^\d+$/.test(w));
    for (const num of wantedNums) {
      if (!new RegExp(`\\b${num}\\b`).test(cand)) return false;
    }

    const forms = ['PEDIATRICO', 'KIDS', 'INFANTIL', 'MULHER', 'AQUA', 'JET', 'VOLUME', 'REFIL', 'XAROPE', 'GOTAS', 'CREME', 'SPRAY', 'MELATONINA', 'CABELOS', 'BD'];
    for (const f of forms) {
      if (wanted.includes(f) && !cand.includes(f)) return false;
    }
    if (/\b(XPE)\b/.test(wanted) && !cand.includes('XAROPE')) return false;
    if (/\b(GTS)\b/.test(wanted) && !cand.includes('GOTAS')) return false;

    return true;
  });

  if (matches.length === 1) {
    return matches[0].ean;
  }
  return null;
}
