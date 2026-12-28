/**
 * @fileoverview Shared verbatim 11-row Met Open Access CSV fixture and LFS/Atom
 * stub helpers used across mirror service and tool integration tests.
 * @module tests/helpers/mirror-fixture
 */

import { createHash } from 'node:crypto';

/**
 * Verbatim lines of the 11-row Met Open Access CSV sample (UTF-8 BOM prepended
 * and lines joined with CRLF when encoded below). Kept as LF TypeScript literals
 * so git/editor line-ending settings can never corrupt embedded CRLFs.
 */
export const REPRO_SAMPLE_LINES = [
  'Object Number,Is Highlight,Is Timeline Work,Is Public Domain,Object ID,Gallery Number,Department,AccessionYear,Object Name,Title,Culture,Period,Dynasty,Reign,Portfolio,Constituent ID,Artist Role,Artist Prefix,Artist Display Name,Artist Display Bio,Artist Suffix,Artist Alpha Sort,Artist Nationality,Artist Begin Date,Artist End Date,Artist Gender,Artist ULAN URL,Artist Wikidata URL,Object Date,Object Begin Date,Object End Date,Medium,Dimensions,Credit Line,Geography Type,City,State,County,Country,Region,Subregion,Locale,Locus,Excavation,River,Classification,Rights and Reproduction,Link Resource,Object Wikidata URL,Metadata Date,Repository,Tags,Tags AAT URL,Tags Wikidata URL',
  '1979.486.1,False,False,False,1,,The American Wing,1979,Coin,One-dollar Liberty Head Coin,,,,,,16429,Maker," ",James Barton Longacre,"American, Delaware County, Pennsylvania 1794–1869 Philadelphia, Pennsylvania"," ","Longacre, James Barton",American,1794      ,1869      ,,http://vocab.getty.edu/page/ulan/500011409,https://www.wikidata.org/wiki/Q3806459,1853,1853,1853,Gold,Dimensions unavailable,"Gift of Heinz L. Stoppelmann, 1979",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/1,,8/14/2024 4:52:51 AM,"Metropolitan Museum of Art, New York, NY",,,',
  '"1972.130a, b",False,False,True,2020,753,The American Wing,1972,Chest of drawers,Chest of Drawers,American,,,,,136,Maker,Attributed to,John Goddard,1723/1724–1785," ","Goddard, John",American,1723      ,1785      ,,http://vocab.getty.edu/page/ulan/500008584,https://www.wikidata.org/wiki/Q62607058,1755–85,1755,1785,"Mahogany, white pine, chestnut",34 3/4 x 36 3/4 x 21 1/2 in. (88.3 x 93.3 x 54.6 cm),"Purchase, Emily Crane Chadbourne Bequest,',
  'Gifts of Mrs. J. Amory Haskell and Mrs. Russell',
  'Sage, by exchange, and The Sylmaris Collection,',
  'Gift of George Coe Graves, by exchange, 1972",Made in,Newport,,,United States,,,,,,,,,http://www.metmuseum.org/art/collection/search/2020,https://www.wikidata.org/wiki/Q116371818,11/21/2025 10:05:27 AM,"Metropolitan Museum of Art, New York, NY",,,',
  '"39.65.54a, b",False,True,False,11492,765,The American Wing,1939,Sculpture,A Chief of the Multnomah Tribe,American,,,,,1620874361,Artist|Founder," |Cast by",Hermon Atkins MacNeil|Roman Bronze Works,"American, Everett, Massachusetts 1866–1947 Queens, New York| "," | ","MacNeil, Hermon Atkins|Roman Bronze Works",American| ,1866      |          ,1947      |          ,|,http://vocab.getty.edu/page/ulan/500027891|,https://www.wikidata.org/wiki/Q610214|,1903; cast ca.1907,1903,1907,Bronze,37 x 10 x 10 1/4 in. (94 x 25.4 x 26 cm),"Bequest of Jacob Ruppert, 1939",,,,,,,,,,,,,,http://www.metmuseum.org/art/collection/search/11492,https://www.wikidata.org/wiki/Q83559781,1/14/2026 4:51:02 AM,"Metropolitan Museum of Art, New York, NY",Bow and Arrow|Men," |http://vocab.getty.edu/page/aat/300025928",https://www.wikidata.org/wiki/Q19827042|https://www.wikidata.org/wiki/Q8441',
  '91.1.800,False,False,True,21814,,Arms and Armor,1891,Sword guard (Tsuba),Sword guard (&lt;i&gt;Tsuba&lt;/i&gt;) Depicting Bodhidharma (達磨図鐔),Japanese,,,,,,,,,,,,,,,,,,18th century,1701,1800,"Iron, gold, silver",D. 3 1/4 in. (8.3 cm); thickness 9/16 in. (1.4 cm); Wt. 8.9 oz. (252.3 g),"Edward C. Moore Collection, Bequest of Edward C. Moore, 1891",,,,,,,,,,,,Sword Furniture-Tsuba,,http://www.metmuseum.org/art/collection/search/21814,,10/6/2025 4:51:04 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
  '"14.40.559a, b",False,False,True,41318,,Asian Art,1914,Snuff bottle,,China,"Qing dynasty (1644–1911), Daoguang mark and period (1821–50)",,,,,,,,,,,,,,,,,,1821,1850,"Porcelain with overglazed enamel colors, ivory stopper",H. 2 1/2 in. (6.4 cm),"Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Snuff Bottles,,http://www.metmuseum.org/art/collection/search/41318,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Ducks|Lotuses,http://vocab.getty.edu/page/aat/300250047|http://vocab.getty.edu/page/aat/300375570,https://www.wikidata.org/wiki/Q3736439|https://www.wikidata.org/wiki/Q3645698',
  '53.60.14,False,False,True,70993,,Asian Art,1953,Rank badge,흉배 _조선|胸背  朝鮮|Civil-Official Hyungbae (Rank Badge),Korea,Joseon dynasty (1392–1910),,,,,,,,,,,,,,,,,late 19th century,1867,1899,Silk embroidery on silk damask,8 1/2 x 8 in. (21.59 x 20.32 cm),"Seymour Fund, 1953",,,,,,,,,,,,Textiles-Embroidered,,http://www.metmuseum.org/art/collection/search/70993,,3/6/2025 4:54:30 AM,"Metropolitan Museum of Art, New York, NY",Cranes,http://vocab.getty.edu/page/aat/300254555,https://www.wikidata.org/wiki/Q25365',
  '14.40.675,True,True,True,192716,604,European Sculpture and Decorative Arts,1914,Relief,Madonna and Child with Angels,"Italian, Florence",,,,,16505,Artist," ",Antonio Rossellino,"Italian, Settignano 1427–ca. 1479 Florence"," ","Rossellino, Antonio",Italian,1427      ,1479      ,,http://vocab.getty.edu/page/ulan/500002855,https://www.wikidata.org/wiki/Q256079,ca. 1455–60,1450,1465,Marble with gilt details on halo and dress,"Overall (confirmed): H. 28 7/8 x W. 21 1/8 in., 90lb. (73.3 x 53.7 cm, 40.8237kg);',
  'Framed: H. 55 5/8 x W. 35 3/4 x D. 6 in., 145lb. (141.3 x 90.8 x 15.2 cm)","Bequest of Benjamin Altman, 1913",,,,,,,,,,,,Sculpture,,http://www.metmuseum.org/art/collection/search/192716,https://www.wikidata.org/wiki/Q29383525,4/2/2025 4:52:28 AM,"Metropolitan Museum of Art, New York, NY",Infants|Women|Angels|Madonna and Child,http://vocab.getty.edu/page/aat/300189561|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/aat/300379004|http://vocab.getty.edu/page/ia/901000052,https://www.wikidata.org/wiki/Q998|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q235113|https://www.wikidata.org/wiki/Q9309699',
  '1979.206.193,False,True,False,312398,341,"Arts of Africa, Oceania, and the Americas",1979,Male figure,Made&ouml; (ambivalent spirit) altar figure,Senufo peoples,,,,,21915,Artist," ",Senufo artist," "," ",Senufo artist," ","          ","          ",,,,late 19th–mid-20th century,1870,1960,"Wood, pigment",H. 23 3/4 in. × W. 5 1/2 in. × D. 5 in. (60.3 × 14 × 12.7 cm),"The Michael C. Rockefeller Memorial Collection, Bequest of Nelson A. Rockefeller, 1979",,Korhogo,,,Côte d\'Ivoire,,,,,,Bandama River,Wood-Sculpture,,http://www.metmuseum.org/art/collection/search/312398,,12/20/2025 4:50:39 AM,"Metropolitan Museum of Art, New York, NY",Men,http://vocab.getty.edu/page/aat/300025928,https://www.wikidata.org/wiki/Q8441',
  '60.71.14,False,False,True,437403,,European Paintings,1960,Painting,Christ and the Woman of Samaria,,,,,,16229,Artist,Style of,Rembrandt,"Dutch, ca. 1655"," ",Rembrandt,Dutch,1606      ,1669      ,,http://vocab.getty.edu/page/ulan/500011051,https://www.wikidata.org/wiki/Q5598,,1650,1660,Oil on wood,25 x 19 1/4 in. (63.5 x 48.9 cm),"Bequest of Lillian S. Timken, 1959",,,,,,,,,,,,Paintings,,http://www.metmuseum.org/art/collection/search/437403,https://www.wikidata.org/wiki/Q19905093,9/17/2025 4:49:46 AM,"Metropolitan Museum of Art, New York, NY",Men|Women|Christ,http://vocab.getty.edu/page/aat/300025928|http://vocab.getty.edu/page/aat/300025943|http://vocab.getty.edu/page/ia/901000087,https://www.wikidata.org/wiki/Q8441|https://www.wikidata.org/wiki/Q467|https://www.wikidata.org/wiki/Q642420',
  '08.200.6,False,False,True,544141,108,Egyptian Art,1908,"Relief, temple of Amenemhat I",Lintel depicting Horus offering an &lt;em&gt;ankh&lt;/em&gt; sign to the Horus name of King Amenemhat I,,Middle Kingdom,Dynasty 12,reign of Amenemhat I -Senwosret I,,,,,,,,,,,,,,,ca. 1981–1952 BCE,-1986,-1947,"Limestone, paint","H. 61 × W. 96.5 × D. 13.3 cm, 182.3 kg (24 × 38 × 5 1/4 in., 402 lb.)","Rogers Fund, 1908",From,,,,Egypt,Memphite Region,Lisht North,Pyramid Temple of Amenemhat I,re-used in foundation,"MMA excavations, 1907–08",,,,http://www.metmuseum.org/art/collection/search/544141,https://www.wikidata.org/wiki/Q116249517,7/25/2026 4:56:29 AM,"Metropolitan Museum of Art, New York, NY",Horus,http://vocab.getty.edu/page/ia/901001076,https://www.wikidata.org/wiki/Q84122',
  '60.598.69,False,False,False,984631,,Drawings and Prints,1960,Print,Salutation (The Annunciation),,,,,,90239161652739176895,Engraver|Artist|Draftsman|Publisher," |After|After intermediary draftsman| ",Valentine Green|Federico Barocci|Josiah Boydell|John Boydell,"British, Salford 1739–1813 London|Italian, Urbino ca. 1535–1612 Urbino|British, Hawarden, Flintshire 1752–1817 Middlesex|British, Dorrington, Shropshire 1720–1804 London"," | | | ","Green, Valentine|Barocci, Federico|Boydell, Josiah|Boydell, John",British|Italian|British|British,1739      |1535      |1752      |1720      ,1813      |1612      |1817      |1804      ,|||,http://vocab.getty.edu/page/ulan/500021991|http://vocab.getty.edu/page/ulan/500115210|http://vocab.getty.edu/page/ulan/500000714|http://vocab.getty.edu/page/ulan/500000875,https://www.wikidata.org/wiki/Q5770067|https://www.wikidata.org/wiki/Q316731|https://www.wikidata.org/wiki/Q6290431|https://www.wikidata.org/wiki/Q321419,"November 17, 1778",1778,1778,Mezzotint,Sheet: 24 1/4 × 18 in. (61.6 × 45.7 cm),"Bequest of Julia H. Manges, in memory of her husband, Dr. Morris Manges, 1960",,,,,,,,,,,,Prints,,http://www.metmuseum.org/art/collection/search/984631,,12/19/2026 4:57:40 AM,"Metropolitan Museum of Art, New York, NY",,,',
] as const;

/** Encode LF CSV lines into UTF-8 with BOM and CRLF line endings. */
export function encodeCsvLines(lines: readonly string[]): Buffer {
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

/** Verbatim 9,384-byte UTF-8 + BOM + CRLF bytes for {@link REPRO_SAMPLE_LINES}. */
export const REPRO_SAMPLE_BYTES = encodeCsvLines(REPRO_SAMPLE_LINES);

/** Build a Git LFS pointer matching `csvBytes`'s SHA-256 digest and byte length. */
export function makeLfsPointer(csvBytes: Uint8Array): {
  oid: string;
  pointer: string;
  size: number;
} {
  const oid = `sha256:${createHash('sha256').update(csvBytes).digest('hex')}`;
  const size = csvBytes.byteLength;
  const pointer = `version https://git-lfs.github.com/spec/v1\noid ${oid}\nsize ${size}\n`;
  return { oid, size, pointer };
}

/** Build a minimal GitHub commits Atom feed with `commitIsoUtc`. */
export function makeAtomXml(commitIsoUtc: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <updated>${commitIsoUtc}</updated>`,
    '  <entry>',
    '    <id>tag:github.com,2008:Grit::Commit/45c700be</id>',
    `    <updated>${commitIsoUtc}</updated>`,
    '    <title>Update MetObjects.csv</title>',
    '  </entry>',
    '</feed>',
  ].join('\n');
}

/** Stub upstream URLs for {@link createSampleMirrorFetch}. */
export const SAMPLE_MIRROR_URLS = {
  lfsPointerUrl: 'https://raw.sample-mirror.test/metmuseum/openaccess/master/MetObjects.csv',
  csvUrl: 'https://media.sample-mirror.test/media/metmuseum/openaccess/master/MetObjects.csv',
  atomFeedUrl:
    'https://github.sample-mirror.test/metmuseum/openaccess/commits/master/MetObjects.csv.atom',
  commitsApiUrl:
    'https://api.sample-mirror.test/repos/metmuseum/openaccess/commits?path=MetObjects.csv&per_page=1',
} as const;

/**
 * Create a self-contained `fetch` stub serving the 11-row sample CSV, its LFS
 * pointer, and an Atom feed dated `commitIsoUtc` at {@link SAMPLE_MIRROR_URLS}.
 */
export function createSampleMirrorFetch(
  commitIsoUtc = '2026-12-21T13:06:00Z',
  csvBytes: Uint8Array = REPRO_SAMPLE_BYTES,
): typeof fetch {
  const { pointer } = makeLfsPointer(csvBytes);
  const atomXml = makeAtomXml(commitIsoUtc);
  return async (input) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.hostname === 'raw.sample-mirror.test') return new Response(pointer);
    if (url.hostname === 'media.sample-mirror.test') {
      return new Response(new Uint8Array(csvBytes));
    }
    if (url.hostname === 'github.sample-mirror.test') return new Response(atomXml);
    throw new Error(`Unexpected mirror stub URL: ${url.href}`);
  };
}
