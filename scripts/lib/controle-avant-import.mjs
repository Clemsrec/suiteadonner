// Compare le fichier du jour à ce que le site publie déjà, AVANT toute écriture.
//
// POURQUOI CE MODULE EXISTE
//
// Dans la nuit du 29 au 30/12/2026, le site de l'Assemblée nationale a été
// piraté. Rien n'indique que les pétitions aient été touchées, mais rien chez
// nous ne l'aurait vu : verifier-coherence.mjs lit le fichier seul, sans savoir
// ce qu'il contenait la semaine d'avant. Son plancher de 3 900 lignes laissait
// disparaître 1 800 pétitions sur 5 729 sans un mot, et un texte réécrit ou un
// compteur abaissé passaient comme une mise à jour ordinaire.
//
// Le contrôle ne dit pas qu'un fichier est faux : il dit qu'il a changé d'une
// façon inhabituelle, et laisse quelqu'un regarder avant que le site ne le
// publie. Un écart vérifié s'accepte avec --accepter-ecarts.

// SEUILS
//
// Relevés le 30/12/2026 en comparant deux dépôts passés à celui du 28/12 : ni
// disparition, ni baisse, ni texte modifié, que ce soit depuis le 21/12 (5 713
// pétitions) ou depuis le 05/10 (4 122 pétitions, douze semaines).

// Une sortie du fichier s'est vue le 28/09/2026 (n° 3122 et 4061) : c'est
// possible, mais assez rare pour être regardé à chaque fois.
export const DISPARUES_MAX = 0;

// Un compteur de signatures ne fait que monter.
export const BAISSES_MAX = 0;

// Quelques corrections isolées restent plausibles : elles sont listées sans
// arrêter l'import. Au-delà, c'est une réécriture d'ensemble.
export const TEXTES_MODIFIES_MAX = 10;

const CHAMPS_TEXTE = {
  titre: "titre",
  description: "description",
  decisionTexte: "texte de décision",
};

// `precedents` : les fiches telles qu'elles sont en base, lues avant l'import.
// `documents` : les fiches que l'import s'apprête à écrire.
export function comparerAvantImport(precedents, documents) {
  const lus = new Map(documents.map((d) => [d.identifiant, d]));
  const disparues = [];
  const baisses = [];
  const textesModifies = [];

  for (const avant of precedents) {
    const { identifiant, titre } = avant;
    const apres = lus.get(identifiant);
    if (!apres) {
      // Déjà constatée absente lors d'un import passé : ce n'est pas nouveau.
      if (!avant.absenteDuFichierDepuis) disparues.push({ identifiant, titre });
      continue;
    }

    // Un nombre qui devient « non renseigné » est une perte au même titre
    // qu'une baisse.
    if (typeof avant.nbVotes === "number" && (apres.nbVotes === null || apres.nbVotes < avant.nbVotes)) {
      baisses.push({ identifiant, titre, de: avant.nbVotes, vers: apres.nbVotes });
    }

    // Seul un texte déjà présent peut être modifié : un champ vide qui se
    // remplit est une décision publiée, le cas attendu.
    const champs = Object.keys(CHAMPS_TEXTE).filter((c) => avant[c] && avant[c] !== apres[c]);
    if (champs.length) {
      textesModifies.push({ identifiant, titre, champs: champs.map((c) => CHAMPS_TEXTE[c]) });
    }
  }

  const blocages = [];
  if (disparues.length > DISPARUES_MAX) {
    blocages.push(`${disparues.length} pétition(s) publiée(s) sur le site ne sont plus dans le fichier`);
  }
  if (baisses.length > BAISSES_MAX) {
    blocages.push(`${baisses.length} pétition(s) ont moins de signatures qu'à l'import précédent`);
  }
  if (textesModifies.length > TEXTES_MODIFIES_MAX) {
    blocages.push(`${textesModifies.length} pétition(s) ont un texte modifié ou effacé`);
  }

  return { disparues, baisses, textesModifies, blocages };
}
