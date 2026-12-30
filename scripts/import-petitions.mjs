#!/usr/bin/env node
// Importe le jeu de données ouvertes des pétitions de l'Assemblée nationale
// (data.gouv.fr) dans Firestore, puis synchronise l'index de recherche.
//
// Toute la lecture, la normalisation et la classification vivent dans
// scripts/lib/petitions-source.mjs, partagé avec scripts/verifier-coherence.mjs :
// une règle ne peut pas diverger entre ce qui est importé et ce qui est testé.
//
// Usage :
//   node scripts/import-petitions.mjs            # importe si le fichier a changé
//   node scripts/import-petitions.mjs --dry-run  # analyse et résume, sans écrire
//   node scripts/import-petitions.mjs --force    # réécrit les documents d'un fichier inchangé, sans toucher au journal
//   node scripts/import-petitions.mjs --accepter-ecarts   # importe malgré des écarts inhabituels, une fois vérifiés
//
// Auth Firestore : credentials Google Cloud ayant accès au projet
// "suiteadonner" — `gcloud auth application-default login` ou la variable
// GOOGLE_APPLICATION_CREDENTIALS pointant vers une clé de compte de service.
//
// Auth Algolia : NEXT_PUBLIC_ALGOLIA_APP_ID et ALGOLIA_ADMIN_KEY (clé Admin,
// jamais la clé Search côté client). Absentes, la synchronisation est ignorée.

import { parse } from "csv-parse/sync";
import {
  CSV_URL,
  calculerStats,
  libelleStatut,
  lirePetitions,
} from "./lib/petitions-source.mjs";
import { comparerAvantImport } from "./lib/controle-avant-import.mjs";

const dryRun = process.argv.includes("--dry-run");

// Le fichier officiel ne change qu'une fois par semaine. Réimporter deux fois
// la même version ne corrige rien et détruit le journal : la deuxième lecture
// se compare à la première, ne trouve aucune différence, et l'accueil annonce
// « aucune pétition ajoutée » alors que la semaine en avait apporté. C'est
// arrivé le 17/08/2026. Par défaut, un fichier inchangé ne déclenche donc
// aucune écriture ; --force passe outre.
const force = process.argv.includes("--force");

// Distinct de --force, qui ne dit rien du contenu : relancer un fichier
// inchangé ne doit pas, au passage, faire accepter des écarts non regardés.
const accepterEcarts = process.argv.includes("--accepter-ecarts");

// `last-modified` vient du stockage objet qui sert le fichier après redirection
// (data.gouv.fr → OVH S3) ; c'est la date de dépôt de la version courante, et
// la seule marque de fraîcheur que la source expose. Absente, l'import passe
// outre plutôt que de se bloquer : mieux vaut réimporter que ne rien faire.
async function telecharger() {
  console.log(`Source canonique : ${CSV_URL}`);
  const res = await fetch(CSV_URL);
  if (!res.ok) {
    throw new Error(`Téléchargement du CSV échoué : ${res.status} ${res.statusText}`);
  }
  const sourceModifieLe = res.headers.get("last-modified");
  console.log(`Fichier déposé le : ${sourceModifieLe ?? "date inconnue (en-tête absent)"}`);
  const records = parse(await res.text(), {
    delimiter: ";",
    columns: true,
    skip_empty_lines: true,
  });
  return { records, sourceModifieLe };
}

// Document Firestore : les champs bruts d'abord, les catégories dérivées
// ensuite, chacune renvoyant à sa règle documentée dans le module source.
function versDocument(p, calculeLe) {
  return {
    identifiant: p.identifiant,
    titre: p.titre,
    description: p.description,
    url: p.url,
    datePublication: p.datePublication,
    dateLimiteVote: p.dateLimiteVote,
    // null et non 0 : 22 pétitions n'ont pas de nombre de signatures dans le
    // fichier. Écrire 0 reviendrait à affirmer « aucun soutien ».
    nbVotes: p.nbVotes,
    statutSource: p.statutSource,
    commissionSource: p.commissionSource,
    legislature: p.legislature,
    decisionTexte: p.decisionTexte,

    recueilTermine: p.recueilTermine,
    motifClassement: p.motifClassement,
    seuilAtteint: p.seuilAtteint,
    // Sans cette ligne, la fiche ne reçoit jamais le seuil que le texte écrit
    // et affirme que le fichier ne l'énonce pas : voir src/lib/errata.ts.
    seuilEnonce: p.seuilEnonce,
    ecartStatutDates: p.ecartStatutDates,
    clotureGroupee: p.clotureGroupee,

    statutLabel: libelleStatut(p),
    sourceCsv: CSV_URL,
    calculeLe,
  };
}

// Compte des dépôts par année, pour l'index /petitions et la navigation entre
// années. Toutes les pétitions du fichier ont une date de publication ; si une
// ligne en manquait un jour, elle resterait accessible par sa fiche et le
// sitemap, simplement absente des listes annuelles.
function compterParAnnee(documents) {
  const compte = new Map();
  for (const d of documents) {
    const annee = d.datePublication?.slice(0, 4);
    if (annee) compte.set(annee, (compte.get(annee) ?? 0) + 1);
  }
  return [...compte]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([annee, nb]) => ({ annee, nb }));
}

// --- Journal hebdomadaire ---------------------------------------------------
//
// Ce que le fichier a changé depuis l'import précédent, pétition par pétition.
// Sans ce journal, un import réussi qui n'apporte presque rien est indiscernable
// d'un import manqué — c'est arrivé : la mise à jour du 10/08/2026 avait bien
// tourné, mais une seule pétition avait été ajoutée, et rien ne le disait.
//
// Le journal ne contient que des différences constatées entre deux lectures du
// même fichier officiel : aucune n'est interprétée. « Décision publiée » veut
// dire que le champ était vide et ne l'est plus, rien de plus. Les événements
// sont plafonnés (les listes servent d'échantillon cliquable, le compte fait foi).

const MAX_EVENEMENTS_LISTES = 12;
const NB_IMPORTS_CONSERVES = 12;

// Représentation minimale d'une pétition dans le journal : de quoi la lister,
// et de quoi la relire dans son état d'alors.
function resume(d) {
  return { identifiant: d.identifiant, titre: d.titre, nbVotes: d.nbVotes };
}

function calculerDelta(precedents, documents, aujourdhui, importPrecedentLe) {
  const avant = new Map(precedents.map((p) => [p.identifiant, p]));
  const lus = new Set(documents.map((d) => d.identifiant));
  // Une pétition déjà constatée absente l'est restée : la compter à chaque
  // import ferait d'une seule sortie un événement hebdomadaire.
  const sorties = precedents
    .filter((p) => !lus.has(p.identifiant) && !p.absenteDuFichierDepuis)
    .map(resume);
  const nouvelles = [];
  const seuilFranchi = [];
  const recueilsClos = [];
  const decisionsPubliees = [];
  const statutsChanges = [];
  let signaturesGagnees = 0;

  for (const d of documents) {
    const p = avant.get(d.identifiant);
    if (!p) {
      nouvelles.push(resume(d));
      continue;
    }
    if (d.nbVotes !== null && p.nbVotes !== null && d.nbVotes > p.nbVotes) {
      signaturesGagnees += d.nbVotes - p.nbVotes;
    }
    if (d.seuilAtteint === true && p.seuilAtteint !== true) seuilFranchi.push(resume(d));
    if (d.recueilTermine && !p.recueilTermine) recueilsClos.push(resume(d));
    if (d.decisionTexte && !p.decisionTexte) {
      decisionsPubliees.push({ ...resume(d), decisionTexte: d.decisionTexte });
    }
    if (d.statutSource !== p.statutSource) {
      statutsChanges.push({ ...resume(d), de: p.statutSource, vers: d.statutSource });
    }
  }

  const tri = (a, b) => (b.nbVotes ?? -1) - (a.nbVotes ?? -1);
  const borner = (liste) => [...liste].sort(tri).slice(0, MAX_EVENEMENTS_LISTES);
  const numeros = (liste) => liste.map((p) => p.identifiant);

  return {
    calculeLe: aujourdhui,
    // null au tout premier import : il n'y a rien à quoi comparer, et le
    // journal ne doit pas prétendre que 4 000 pétitions sont « nouvelles ».
    depuis: importPrecedentLe,
    total: documents.length,
    nbNouvelles: nouvelles.length,
    nbSeuilFranchi: seuilFranchi.length,
    nbRecueilsClos: recueilsClos.length,
    nbDecisionsPubliees: decisionsPubliees.length,
    nbStatutsChanges: statutsChanges.length,
    nbSorties: sorties.length,
    signaturesGagnees,
    nouvelles: borner(nouvelles),
    seuilFranchi: borner(seuilFranchi),
    recueilsClos: borner(recueilsClos),
    decisionsPubliees: borner(decisionsPubliees),
    statutsChanges: borner(statutsChanges),
    sorties: borner(sorties),
    // Les listes s'arrêtent à douze fiches, le compteur fait foi. Les numéros,
    // eux, sont tous gardés : le relevé de la newsletter du 21/09/2026 comptait
    // quinze pétitions et ne pouvait nommer que douze d'entre elles.
    identifiants: {
      nouvelles: numeros(nouvelles),
      seuilFranchi: numeros(seuilFranchi),
      recueilsClos: numeros(recueilsClos),
      decisionsPubliees: numeros(decisionsPubliees),
      statutsChanges: numeros(statutsChanges),
      sorties: numeros(sorties),
    },
  };
}

// L'état précédent est lu dans la collection elle-même, juste avant d'être
// écrasé : c'est la seule source qui contienne les champs dérivés d'alors, et
// 4 000 lectures par semaine ne pèsent rien.
async function lireEtatPrecedent(db) {
  const snap = await db.collection("petitions").select(
    "identifiant", "titre", "description", "nbVotes", "seuilAtteint", "recueilTermine", "decisionTexte",
    "statutSource", "absenteDuFichierDepuis"
  ).get();
  const precedents = snap.docs.map((d) => d.data());
  const stats = await db.collection("meta").doc("stats").get();
  return { precedents, importPrecedentLe: stats.exists ? (stats.data().calculeLe ?? null) : null };
}

async function connecterFirestore() {
  const { initializeApp, applicationDefault, getApps } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");

  if (!getApps().length) {
    initializeApp({ credential: applicationDefault(), projectId: "suiteadonner" });
  }
  return getFirestore();
}

// Date de dépôt de la version importée la dernière fois, ou null si l'import
// précédent est antérieur à ce champ — dans ce cas on importe.
async function lireSourcePrecedente(db) {
  const stats = await db.collection("meta").doc("stats").get();
  return stats.exists ? (stats.data().sourceModifieLe ?? null) : null;
}

async function ecrireFirestore(db, documents, stats, aujourdhui, sourceModifieLe, memeFichier, etatPrecedent) {
  const { Timestamp } = await import("firebase-admin/firestore");
  const { precedents, importPrecedentLe } = etatPrecedent;

  // Le delta se calcule AVANT d'écraser la collection ; s'il échoue, l'import
  // continue sans journal — la mise à jour des données passe avant le récit.
  let delta = null;
  try {
    if (precedents.length) delta = calculerDelta(precedents, documents, aujourdhui, importPrecedentLe);
    console.log(
      delta
        ? `Delta depuis ${delta.depuis} : +${delta.nbNouvelles} pétitions · ${delta.nbSeuilFranchi} seuil(s) franchi(s) · ` +
          `${delta.nbRecueilsClos} recueil(s) clos · ${delta.nbDecisionsPubliees} décision(s) publiée(s) · ` +
          `${delta.nbStatutsChanges} statut(s) changé(s) · +${delta.signaturesGagnees} signatures`
        : "Premier import : pas d'état précédent, journal non calculé."
    );
  } catch (err) {
    console.error("Journal non calculé (l'import continue) :", err.message);
  }

  const TAILLE_LOT = 450;
  for (let i = 0; i < documents.length; i += TAILLE_LOT) {
    const lot = db.batch();
    for (const d of documents.slice(i, i + TAILLE_LOT)) {
      lot.set(db.collection("petitions").doc(d.identifiant), d);
    }
    await lot.commit();
    console.log(`  importé ${Math.min(i + TAILLE_LOT, documents.length)}/${documents.length}`);
  }

  // Une pétition qui sort du fichier n'est pas supprimée : sa fiche a pu être
  // lue et citée. Elle est marquée, et garde les valeurs de la dernière lecture
  // qui la contenait (son `calculeLe`). Le 28/09/2026, les n° 3122 et 4061 ont
  // quitté le fichier ; leurs fiches affichaient encore « En cours de
  // signature » comme si l'import du jour le disait. Une pétition qui revient
  // est réécrite par le `set` ci-dessus, et perd donc sa marque.
  const absentes = [];
  const lus = new Set(documents.map((d) => d.identifiant));
  for (const p of precedents) {
    if (lus.has(p.identifiant)) continue;
    absentes.push(p.identifiant);
    if (!p.absenteDuFichierDepuis) {
      await db.collection("petitions").doc(p.identifiant).update({ absenteDuFichierDepuis: aujourdhui });
      console.log(`  n° ${p.identifiant} absente du fichier : marquée, non supprimée.`);
    }
  }

  await db
    .collection("meta")
    .doc("stats")
    .set({ ...stats, sourceModifieLe, updatedAt: Timestamp.now() });

  // Un document unique porte la liste des identifiants et les années de dépôt :
  // le sitemap et l'index /petitions se servent en une lecture, au lieu
  // d'énumérer la collection à chaque passage de robot. ~30 Ko pour 4 000
  // identifiants, loin de la limite de 1 Mo par document.
  await db.collection("meta").doc("sitemap").set({
    calculeLe: stats.calculeLe,
    identifiants: documents.map((d) => d.identifiant),
    annees: compterParAnnee(documents),
    updatedAt: Timestamp.now(),
  });

  // Le journal garde les derniers imports, le plus récent en tête : l'accueil
  // n'affiche que le premier, l'historique borné évite que le document grossisse
  // sans fin. Un import relancé le même jour remplace son entrée au lieu de la
  // dupliquer.
  // Un delta calculé contre un import du même jour ne compare pas deux semaines
  // mais deux lectures du même fichier : il n'apprend rien et écraserait le récit
  // réel de la semaine. On garde l'entrée existante.
  // Même raisonnement pour un import forcé sur un fichier déjà importé : les
  // documents sont réécrits (un champ ajouté à l'import doit pouvoir arriver
  // sans attendre le fichier suivant), mais la comparaison porte sur deux
  // lectures du même fichier et remplacerait le récit de la semaine par
  // « aucune pétition ajoutée ».
  if (memeFichier) {
    console.log("Journal inchangé : même fichier que l'import précédent, rien à comparer.");
  } else if (delta && delta.depuis === delta.calculeLe) {
    console.log("Journal inchangé : l'import précédent date du même jour, rien à comparer.");
  } else if (delta) {
    const ref = db.collection("meta").doc("journal");
    const existant = await ref.get();
    const anciens = existant.exists ? (existant.data().imports ?? []) : [];
    const imports = [delta, ...anciens.filter((i) => i.calculeLe !== delta.calculeLe)].slice(
      0,
      NB_IMPORTS_CONSERVES
    );
    await ref.set({ imports, updatedAt: Timestamp.now() });
  }
  return absentes;
}

async function synchroniserAlgolia(documents, absentes) {
  const appId = process.env.NEXT_PUBLIC_ALGOLIA_APP_ID;
  const adminKey = process.env.ALGOLIA_ADMIN_KEY;
  const indexName = process.env.NEXT_PUBLIC_ALGOLIA_INDEX_NAME || "petitions";

  if (!appId || !adminKey) {
    console.log(
      "\nAlgolia non configuré (NEXT_PUBLIC_ALGOLIA_APP_ID / ALGOLIA_ADMIN_KEY absents) — synchronisation ignorée."
    );
    return;
  }

  const { algoliasearch } = await import("algoliasearch");
  const client = algoliasearch(appId, adminKey);

  await client.setSettings({
    indexName,
    indexSettings: {
      searchableAttributes: ["titre", "commissionSource", "unordered(description)"],
      attributesForFaceting: ["statutSource", "motifClassement"],
      // nbVotes peut être null : Algolia range alors ces objets en fin de tri,
      // ce qui est le comportement voulu.
      customRanking: ["desc(nbVotes)"],
    },
  });

  const records = documents.map((d) => ({
    objectID: d.identifiant,
    titre: d.titre,
    description: d.description.slice(0, 2000),
    statutSource: d.statutSource,
    statutLabel: d.statutLabel,
    motifClassement: d.motifClassement,
    commissionSource: d.commissionSource,
    nbVotes: d.nbVotes,
    datePublication: d.datePublication,
    url: d.url,
  }));

  console.log(`\nSynchronisation Algolia (index "${indexName}")...`);
  await client.saveObjects({ indexName, objects: records, waitForTasks: false });
  console.log(`  ${records.length} objets envoyés.`);
  // La recherche ne propose que ce que le fichier contient : une pétition
  // sortie reste consultable par sa fiche, pas trouvable comme si elle y était.
  if (absentes.length) {
    await client.deleteObjects({ indexName, objectIDs: absentes, waitForTasks: false });
    console.log(`  ${absentes.length} objet(s) retiré(s) : pétitions absentes du fichier.`);
  }
}

// Compare le fichier à la base et dit si l'import peut continuer. Rend `false`
// sans avoir rien écrit : le site garde alors les chiffres de l'import précédent.
function controlerAvantEcriture(precedents, documents) {
  const { disparues, baisses, textesModifies, blocages } = comparerAvantImport(precedents, documents);

  console.log("\n--- Comparaison avec l'import précédent ---");
  console.log(
    `  ${disparues.length} pétition(s) disparue(s) · ${baisses.length} baisse(s) de signatures · ` +
      `${textesModifies.length} texte(s) modifié(s)`
  );
  const LISTE_MAX = 20;
  const lister = (liste, detail) => {
    for (const p of liste.slice(0, LISTE_MAX)) console.log(`    n° ${p.identifiant} ${detail(p)} · ${p.titre}`);
    if (liste.length > LISTE_MAX) console.log(`    … et ${liste.length - LISTE_MAX} autre(s)`);
  };
  lister(disparues, () => "n'est plus dans le fichier");
  lister(baisses, (p) => `${p.de} -> ${p.vers ?? "non renseigné"} signatures`);
  lister(textesModifies, (p) => `${p.champs.join(", ")}`);

  if (!blocages.length) return true;
  if (accepterEcarts) {
    console.log(`\n--accepter-ecarts : import poursuivi malgré ${blocages.length} écart(s) inhabituel(s).`);
    return true;
  }

  const resume = `Import arrêté, rien n'a été écrit : ${blocages.join(" ; ")}.`;
  // Forme reconnue par GitHub Actions, qui l'affiche en tête de la page du run.
  if (process.env.GITHUB_ACTIONS) console.log(`::error::${resume}`);
  console.error(
    `\n${resume}\n` +
      "Le site garde les chiffres de l'import précédent. Comparer les pétitions listées ci-dessus à leur\n" +
      "page sur petitions.assemblee-nationale.fr. Si les écarts sont réels, relancer avec --accepter-ecarts\n" +
      "(sur GitHub : Actions, Import hebdomadaire des pétitions, Run workflow, cocher « accepter_ecarts »)."
  );
  return false;
}

async function main() {
  const aujourdhui = new Date().toISOString().slice(0, 10);
  const { records, sourceModifieLe } = await telecharger();
  const { petitions, clotures } = lirePetitions(records, aujourdhui);
  const stats = calculerStats(petitions, clotures, aujourdhui);
  const documents = petitions.map((p) => versDocument(p, aujourdhui));

  console.log(`\n${petitions.length} pétitions lues et normalisées.`);
  console.log("Agrégats :", stats);
  console.log(
    `\nÉcarts constatés et conservés tels quels : ` +
      `${stats.ecartStatutDates} statut/dates · ${stats.signaturesInconnues} sans nombre de signatures.`
  );

  if (dryRun) {
    console.log("\n--dry-run : aucune écriture.");
    console.log("Exemple de document :", documents[0]);
    return;
  }

  const db = await connecterFirestore();

  // Sortie en succès, et non en échec : un fichier pas encore republié est le
  // cas nominal des passages de rattrapage, pas une anomalie à signaler.
  const importePrecedemment = await lireSourcePrecedente(db);
  const memeFichier = Boolean(sourceModifieLe && sourceModifieLe === importePrecedemment);
  if (!force && memeFichier) {
    console.log(
      `\nFichier inchangé depuis le dernier import (déposé le ${sourceModifieLe}) — aucune écriture.`
    );
    return;
  }

  // Une base illisible fait échouer l'import ici : sans point de comparaison,
  // mieux vaut garder la semaine passée que publier sans contrôle.
  const etatPrecedent = await lireEtatPrecedent(db);
  if (!controlerAvantEcriture(etatPrecedent.precedents, documents)) {
    process.exitCode = 1;
    return;
  }

  console.log("\nÉcriture dans Firestore (collection `petitions` + `meta/stats` + `meta/sitemap` + `meta/journal`)...");
  const absentes = await ecrireFirestore(db, documents, stats, aujourdhui, sourceModifieLe, memeFichier, etatPrecedent);
  await synchroniserAlgolia(documents, absentes);
  console.log("\nImport terminé.");
}

main().catch((err) => {
  console.error("Échec de l'import :", err);
  process.exitCode = 1;
});
