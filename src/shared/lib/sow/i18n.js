// Fixed words of the printed sheet, in the three languages a sub can get.
// The scope text itself is translated by the AI (see ai.js → translateTrade).

const T = {
  scope:   ['SCOPE OF WORK', 'ESCOPO DE SERVIÇO', 'ALCANCE DEL TRABAJO'],
  step:    ['Step', 'Etapa', 'Etapa'],
  of:      ['of', 'de', 'de'],
  when:    ['WHEN', 'QUANDO', 'CUÁNDO'],
  stop:    ['STOP: read this first', 'PARE: leia isto primeiro', 'ALTO: lea esto primero'],
  forget:  ["DON'T FORGET", 'NÃO ESQUEÇA', 'NO OLVIDE'],
  work:    ['Your work', 'Seu serviço', 'Su trabajo'],
  confirm: ['Ask Omega before you start', 'Pergunte à Omega antes de começar', 'Pregunte a Omega antes de empezar'],
  not:     ['Not your work', 'Não é com você', 'No le toca a usted'],
  done:    ['Finished means', 'Está pronto quando', 'Está terminado cuando'],
  mat:     ['Material', 'Material', 'Material'],
  matTxt:  [
    'Omega supplies the rough material. Finish material is selected by the owner. Check that it is on site before you start. If something is missing, call Omega. Do not buy it yourself.',
    'A Omega fornece o material de rough. O material de acabamento é escolhido pelo cliente. Confira se já está na obra antes de começar. Se faltar algo, ligue para a Omega. Não compre por conta própria.',
    'Omega suministra el material de rough. El material de acabado lo elige el cliente. Revise que esté en la obra antes de empezar. Si falta algo, llame a Omega. No lo compre por su cuenta.',
  ],
  draw:    ['Drawings', 'Desenhos', 'Dibujos'],
  note:    [
    'Dimensions come from the sales visit. Positions were drawn from photos. Measure on site before you cut or order.',
    'As medidas são da visita de venda. As posições foram desenhadas pelas fotos. Meça na obra antes de cortar ou encomendar.',
    'Las medidas son de la visita de venta. Las posiciones se dibujaron a partir de fotos. Mida en la obra antes de cortar o pedir.',
  ],
  legend:  [
    'Orange = new. Red dashed = remove. Gray = existing. Purple = partitions. Blue = tile.',
    'Laranja = novo. Vermelho tracejado = remover. Cinza = existente. Roxo = divisórias. Azul = azulejo.',
    'Naranja = nuevo. Rojo punteado = quitar. Gris = existente. Morado = divisiones. Azul = azulejo.',
  ],
  photos:  ['Site photos (before)', 'Fotos da obra (antes)', 'Fotos de la obra (antes)'],
  draft:   ['DRAFT. Not approved for work.', 'RASCUNHO. Não aprovado para execução.', 'BORRADOR. No aprobado para trabajar.'],
  approved: ['Approved by', 'Aprovado por', 'Aprobado por'],
  version: ['Version', 'Versão', 'Versión'],
};

const IDX = { en: 0, pt: 1, es: 2 };
export const sheetWord = (key, lang = 'en') => (T[key] ? T[key][IDX[lang] ?? 0] : key);
