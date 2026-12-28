//! Local runtime sync for **Science** marketplace plugins.
//!
//! When a user enables or disables any Science plugin (`science-overview`,
//! `scientific-literature`, `structural-biology`, `genomics`, `chemistry`,
//! `mass-spectrometry`), this module writes or removes managed `SKILL.md` files
//! into `~/.claude/skills/<slug>/SKILL.md` and `~/.codex/skills/<slug>/SKILL.md`
//! (marked with [`MANAGED_SKILL_MARKER`] so user-authored skills are never
//! overwritten or deleted). Shared utility skills (such as `uv`, `credentials`,
//! `workflow-skill-creator`, `pubmed-database`, and `literature-search-openalex`)
//! remain installed as long as at least one enabled Science plugin provides them.
//!
//! `$CLAUDE_CONFIG_DIR` and `$CODEX_HOME` move these folders, as they move the CLIs.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::agent_configs::Homes;
use crate::keychain::SecretStore;
#[cfg(feature = "desktop")]
use crate::keychain::Keychain;

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

const MANAGED_SKILL_MARKER: &str = "<!-- managed-by: terminalx-science -->";
const KEYCHAIN_SERVICE: &str = "com.terminalx.next.plugins";
const KEYCHAIN_API_KEYS_ACCOUNT: &str = "plugin-api-keys";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredApiKey {
    api_key: String,
    #[serde(default)]
    connected_at_ms: i64,
}

/// Sanitized API key status returned to the frontend (raw keys never leave Rust/Keychain).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiKeyView {
    pub provider_id: String,
    pub masked_key: String,
    pub connected_at_ms: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn mask_api_key(raw: &str) -> String {
    let chars: Vec<char> = raw.trim().chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn normalize_provider_id(provider_id: &str) -> Result<String> {
    let clean = provider_id.trim().to_ascii_lowercase();
    if clean.is_empty()
        || clean.len() > 64
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!("Invalid API key provider identifier.");
    }
    Ok(clean)
}

fn load_api_keys_map(store: &dyn SecretStore) -> Result<BTreeMap<String, StoredApiKey>> {
    let Some(bytes) = store.get(KEYCHAIN_SERVICE, KEYCHAIN_API_KEYS_ACCOUNT)? else {
        return Ok(BTreeMap::new());
    };
    if bytes.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(serde_json::from_slice(&bytes).unwrap_or_default())
}

fn save_api_keys_map(
    store: &dyn SecretStore,
    map: &BTreeMap<String, StoredApiKey>,
) -> Result<()> {
    let bytes = serde_json::to_vec(map)?;
    store.set(KEYCHAIN_SERVICE, KEYCHAIN_API_KEYS_ACCOUNT, &bytes)?;
    Ok(())
}

fn views_from_map(map: &BTreeMap<String, StoredApiKey>) -> Vec<PluginApiKeyView> {
    map.iter()
        .map(|(provider_id, entry)| PluginApiKeyView {
            provider_id: provider_id.clone(),
            masked_key: mask_api_key(&entry.api_key),
            connected_at_ms: entry.connected_at_ms,
        })
        .collect()
}

pub fn list_api_keys_in(store: &dyn SecretStore) -> Result<Vec<PluginApiKeyView>> {
    Ok(views_from_map(&load_api_keys_map(store)?))
}

pub fn save_api_key_in(
    store: &dyn SecretStore,
    provider_id: &str,
    api_key: &str,
) -> Result<Vec<PluginApiKeyView>> {
    let provider = normalize_provider_id(provider_id)?;
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        bail!("Paste an API key before signing in.");
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("API key cannot contain spaces or line breaks.");
    }
    let mut map = load_api_keys_map(store)?;
    map.insert(
        provider,
        StoredApiKey {
            api_key: trimmed.to_string(),
            connected_at_ms: now_ms(),
        },
    );
    save_api_keys_map(store, &map)?;
    Ok(views_from_map(&map))
}

pub fn remove_api_key_in(
    store: &dyn SecretStore,
    provider_id: &str,
) -> Result<Vec<PluginApiKeyView>> {
    let provider = normalize_provider_id(provider_id)?;
    let mut map = load_api_keys_map(store)?;
    map.remove(&provider);
    save_api_keys_map(store, &map)?;
    Ok(views_from_map(&map))
}

struct ScienceSkillSpec {
    plugins: &'static [&'static str],
    slug: &'static str,
    title: &'static str,
    description: &'static str,
    guidance: &'static str,
}

const SCIENCE_SKILLS: &[ScienceSkillSpec] = &[
    // ── Science Overview ─────────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["science-overview"],
        slug: "science-overview",
        title: "Science Overview",
        description: "Science highlights and an overview of the main science plugins.",
        guidance: "Guide researchers to the right scientific plugins across Scientific Literature, Structural Biology, Genomics, Chemistry, and Mass Spectrometry.",
    },
    // ── Shared Science Utilities ─────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &[
            "scientific-literature",
            "structural-biology",
            "genomics",
            "chemistry",
            "mass-spectrometry",
        ],
        slug: "credentials",
        title: "Scientific API Credentials",
        description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.",
        guidance: "Verify required environment variables without printing secrets; guide the user to set missing API keys cleanly.",
    },
    ScienceSkillSpec {
        plugins: &[
            "scientific-literature",
            "structural-biology",
            "genomics",
            "chemistry",
            "mass-spectrometry",
        ],
        slug: "uv",
        title: "uv Python Package Manager",
        description: "Checks whether the uv Python package manager is installed and ensures uv is on PATH for reproducible scientific scripts.",
        guidance: "Verify `uv` availability and use isolated `uv run` environments for Python scientific helper scripts.",
    },
    ScienceSkillSpec {
        plugins: &[
            "scientific-literature",
            "structural-biology",
            "genomics",
            "chemistry",
            "mass-spectrometry",
        ],
        slug: "workflow-skill-creator",
        title: "Scientific Workflow Skill Creator",
        description: "Distills a completed scientific workflow or interaction into a reusable agent skill.",
        guidance: "Capture verified commands, data schemas, and validation checks from a completed analysis into a reproducible skill.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature", "chemistry"],
        slug: "literature-search-openalex",
        title: "OpenAlex Literature Search",
        description: "Query the OpenAlex scholarly database for research papers, authors, institutions, topics, and citation graphs.",
        guidance: "Search OpenAlex with structured filters and return verified DOIs, publication years, and citation counts.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature", "chemistry"],
        slug: "pubmed-database",
        title: "PubMed Database Search",
        description: "Search PubMed for scientific literature, including published clinical trials, and fetch abstracts and full text links.",
        guidance: "Query NCBI PubMed E-utilities with MeSH/boolean queries and cite canonical PMIDs and DOIs.",
    },
    // ── Scientific Literature ────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "citation-check-viewer",
        title: "Citation Check Viewer",
        description: "Interactive scientific citations diagnostics and reference auditing viewer.",
        guidance: "Render bibliography metadata and verification results using the Citations Viewer diagnostics workflow.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "citation-checker",
        title: "Scientific Citation Checker",
        description: "Audits scientific bibliographies and fact-checks attributed claims against cited papers.",
        guidance: "Extract references, resolve DOIs/PMIDs, and verify each attributed claim against source text.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "clinical-trials-database",
        title: "ClinicalTrials.gov Database",
        description: "Query ClinicalTrials.gov via APIv2 by condition, drug, location, phase, or status.",
        guidance: "Use ClinicalTrials.gov API v2 filters to inspect trial arms, endpoints, enrollment, and NCT identifiers.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "curated-dataset-viewer",
        title: "Curated Dataset Viewer",
        description: "Displays curated scientific datasets as an interactive table with source evidence quotes and provenance.",
        guidance: "Present extracted scientific tables with linked source quotes and pipeline provenance metadata.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "dataset-curator",
        title: "Scientific Dataset Curator",
        description: "Extracts structured data points, measurements, and annotations from scientific literature into strict JSON.",
        guidance: "Parse experimental measurements and units into strict validated JSON records linked to source quotes.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "literature-search-arxiv",
        title: "arXiv Literature Search",
        description: "Search for scientific papers, preprints, and publications on arXiv and extract metadata and abstracts.",
        guidance: "Query the arXiv API by category, author, and date window; return canonical arXiv IDs and PDF links.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "literature-search-biorxiv",
        title: "bioRxiv & medRxiv Search",
        description: "Browse and filter life sciences, biology, and medical preprints from bioRxiv and medRxiv.",
        guidance: "Filter bioRxiv/medRxiv preprints by subject area and date, noting preprint peer-review status clearly.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "literature-search-europepmc",
        title: "Europe PMC Search",
        description: "Search Europe PMC for scientific literature and download open-access full texts and PDFs.",
        guidance: "Query Europe PMC REST APIs for full-text JATS XML, PMCIDs, and open-access literature.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "map-ncbi-taxonomy",
        title: "Map NCBI Taxonomy",
        description: "Map a free-text species name to a canonical NCBI Taxonomy ID.",
        guidance: "Resolve organism common or scientific names to canonical NCBI Taxonomy IDs and lineages.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "map-uberon",
        title: "Map UBERON Ontology",
        description: "Map a free-text anatomical location or cell type to a canonical UBERON/CL term.",
        guidance: "Ground tissue, organ, and cell-type strings to standard UBERON and Cell Ontology identifiers.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "openfda-database",
        title: "openFDA Database",
        description: "Query, search, and download data from the openFDA API for drugs, devices, foods, and adverse events.",
        guidance: "Query openFDA endpoints for drug labels, FAERS adverse event reports, and recall records.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "paper-finder",
        title: "Academic Paper Finder",
        description: "Download academic papers and literature (PDFs, XML, TeX, figures, and supplements).",
        guidance: "Locate legal open-access full texts and supplementary files via DOI, PMCID, or arXiv ID.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "paper-processing",
        title: "Paper Processing",
        description: "Decompose downloaded academic paper directories, PDFs, or supplementary files (.xlsx, .xml, figures).",
        guidance: "Extract clean text, tables, figures, and structured metadata from academic PDFs and supplements.",
    },
    ScienceSkillSpec {
        plugins: &["scientific-literature"],
        slug: "predictingthepast",
        title: "Predicting the Past (Aeneas / Ithaca)",
        description: "Ancient text restoration, attribution, dating, contextualization, and embedding via Aeneas (Latin) / Ithaca (Greek).",
        guidance: "Run epigraphic text restoration, provenance attribution, and chronological dating workflows.",
    },
    // ── Structural Biology ───────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "alphafold-database-fetch-and-analyze",
        title: "AlphaFold DB Fetch & Analyze",
        description: "Retrieve and analyze AlphaFold predicted 3D structures and pLDDT/PAE confidence profiles.",
        guidance: "Fetch AlphaFold DB mmCIF/PDB structures by UniProt accession and interpret per-residue pLDDT and PAE domains.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "alphafold-kinome",
        title: "AlphaFold Kinome",
        description: "Find upstream Ser/Thr kinases for a phosphosite and profile predicted pSer/pThr sites across the kinome.",
        guidance: "Analyze phosphosite motifs and rank candidate upstream kinases using structural and sequence context.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "biomolecular-structure-viewer",
        title: "Biomolecular Structure Viewer",
        description: "Interactive 3D biomolecular structure viewer via Mol*.",
        guidance: "Load PDB/mmCIF structures in the Mol* viewer and annotate active sites, ligands, and mutations.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "foldseek-structural-search",
        title: "Foldseek Structural Search",
        description: "Perform 3D structural searches of proteins against PDB, AlphaFold DB, and CATH.",
        guidance: "Query Foldseek to discover remote structural homologs and report TM-scores, RMSD, and aligned regions.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "human-protein-atlas-database",
        title: "Human Protein Atlas Database",
        description: "Retrieve semi-quantitative protein expression and spatial subcellular localization data.",
        guidance: "Query Human Protein Atlas entries for tissue specificity, RNA/protein expression, and subcellular compartments.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "interpro-database",
        title: "InterPro Database",
        description: "Identify domains, families, and functional sites in proteins via InterPro.",
        guidance: "Retrieve InterPro domain architectures, Pfam families, and conserved active-site annotations.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "ncbi-sequence-fetch",
        title: "NCBI Sequence Fetch",
        description: "Retrieve protein and nucleotide sequences from NCBI databases using E-utilities.",
        guidance: "Fetch FASTA/GenBank sequences cleanly by RefSeq or GenBank accession with verified metadata.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "pdb-database",
        title: "RCSB PDB Database",
        description: "Search for and download experimentally determined 3D structures for biomolecules from RCSB PDB.",
        guidance: "Query RCSB PDB by sequence, ligand, resolution, or experimental method and fetch mmCIF/PDB coordinates.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "protein-sequence-msa",
        title: "Protein Sequence MSA",
        description: "Perform multiple sequence alignment of proteins with EBI Clustal Omega.",
        guidance: "Align homologous protein sequences and highlight conserved catalytic motifs and substitutions.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "protein-sequence-similarity-search",
        title: "Protein Sequence Similarity Search",
        description: "Search for homologous protein sequences using MMseqs2 or BLAST.",
        guidance: "Run MMseqs2 or BLAST homology searches and summarize E-values, sequence identity, and coverage.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "pymol",
        title: "PyMOL Molecular Visualization",
        description: "Visualize, analyze, and render protein and molecular structures using PyMOL.",
        guidance: "Generate clean reproducible PyMOL scripts for structural superpositions, contact analysis, and publication figures.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "reactome-database",
        title: "Reactome Pathway Database",
        description: "Query the Reactome database for biological pathways and over-representation analysis.",
        guidance: "Inspect Reactome pathway hierarchies, molecular reactions, and enrichment statistics.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "string-database",
        title: "STRING Interaction Database",
        description: "Query STRING for protein-protein interactions, functional enrichment, and homology.",
        guidance: "Fetch STRING interaction partners, combined confidence scores, and evidence channel breakdowns.",
    },
    ScienceSkillSpec {
        plugins: &["structural-biology"],
        slug: "uniprot-database",
        title: "UniProt Database",
        description: "Access protein metadata, function, taxonomy, and sequences across UniProtKB, UniParc, and UniRef.",
        guidance: "Query UniProt REST APIs for reviewed Swiss-Prot annotations, isoforms, PTMs, and cross-references.",
    },
    // ── Genomics ─────────────────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "alphagenome-atlas-website-links",
        title: "AlphaGenome Atlas Website Links",
        description: "Constructs deep-links and URLs for the AlphaGenome Atlas website.",
        guidance: "Build canonical AlphaGenome Atlas genomic coordinate and variant deep-links.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "alphagenome-single-variant-analysis",
        title: "AlphaGenome Single Variant Analysis",
        description: "Analyze genetic variant effects on gene expression (RNA-seq), chromatin accessibility, and splicing.",
        guidance: "Evaluate regulatory impact of SNPs/indels across tissues and molecular modalities using AlphaGenome.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "alphagenome-variant-impact-score",
        title: "AlphaGenome Variant Impact Score",
        description: "Score, annotate, and rank the functional impact of genetic variants using AlphaGenome AVI.",
        guidance: "Compute and rank AlphaGenome Variant Impact (AVI) scores across candidate locus variants.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "clinvar-database",
        title: "ClinVar Database",
        description: "Retrieve clinical significance, pathogenicity classifications (Pathogenic, Benign, VUS), and review stars.",
        guidance: "Query NCBI ClinVar for variant clinical assertions, conditions, and submission consensus.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "dbsnp-database",
        title: "dbSNP Database",
        description: "Look up, map, and search for short genetic variants (SNPs, indels) in NCBI dbSNP.",
        guidance: "Resolve rsIDs to GRCh38/GRCh37 coordinates, alleles, and reference placements.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "embl-ebi-ols",
        title: "EMBL-EBI Ontology Lookup Service",
        description: "Query and search EMBL-EBI OLS for biomedical ontology terms, definitions, and hierarchies.",
        guidance: "Resolve EFO, MONDO, HPO, and GO ontology terms via the EMBL-EBI OLS4 API.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "encode-ccres-database",
        title: "ENCODE cCREs Database",
        description: "Query the ENCODE Registry of cis-Regulatory Elements (cCREs) via the SCREEN API.",
        guidance: "Inspect promoter-like, enhancer-like, and CTCF-bound cCRE annotations overlapping genomic loci.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "ensembl-database",
        title: "Ensembl Database",
        description: "Query Ensembl to resolve gene, transcript, and protein IDs and fetch genomic sequences.",
        guidance: "Use Ensembl REST APIs for gene coordinates, canonical transcripts, VEP consequences, and orthologs.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "gnomad-database",
        title: "gnomAD Database",
        description: "Query the Genome Aggregation Database (gnomAD) for population allele frequencies and constraint.",
        guidance: "Retrieve gnomAD allele frequencies across genetic ancestry groups and gene pLI/LOEUF constraint metrics.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "gtex-database",
        title: "GTEx Database",
        description: "Retrieve quantitative RNA expression data and variant eQTL/sQTL information from GTEx.",
        guidance: "Query GTEx Portal APIs for tissue-specific median TPM expression and significant eQTL effect sizes.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "jaspar-database",
        title: "JASPAR Database",
        description: "Query JASPAR for Transcription Factor binding profiles and Position Frequency Matrices.",
        guidance: "Retrieve JASPAR TF motif matrices and scan genomic intervals for binding site disruptions.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "opentargets-database",
        title: "Open Targets Platform",
        description: "Query Open Targets Platform for target-disease associations, drug target discovery, and tractability.",
        guidance: "Use Open Targets GraphQL APIs to synthesize genetic, somatic, and clinical evidence linking genes to diseases.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "quickgo-database",
        title: "QuickGO Database",
        description: "Query QuickGO and Evidence & Conclusion Ontology (ECO) REST APIs for Gene Ontology annotations.",
        guidance: "Retrieve GO terms, ancestor/descendant graphs, and curated protein GO annotations.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "ucsc-conservation-and-tfbs",
        title: "UCSC Conservation & TFBS",
        description: "Fetch Evolutionary Conservation scores (phyloP, phastCons) and Transcription Factor Binding Sites.",
        guidance: "Query UCSC Genome Browser tracks for phyloP/phastCons conservation and TFBS clusters.",
    },
    ScienceSkillSpec {
        plugins: &["genomics"],
        slug: "unibind-database",
        title: "UniBind Database",
        description: "Query UniBind for experimentally validated transcription factor binding sites (TFBS).",
        guidance: "Inspect ChIP-seq-validated TFBS predictions overlapping regulatory regions of interest.",
    },
    // ── Chemistry ────────────────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "chembl-database",
        title: "ChEMBL Database",
        description: "Query ChEMBL for bioactive molecules, drug targets, bioactivity data, and approved drugs.",
        guidance: "Search ChEMBL APIs for IC50/Ki bioactivities, mechanisms of action, and clinical candidate structures.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-cofolding",
        title: "Cheminformatics Co-folding",
        description: "Co-folds protein-ligand, protein-DNA/RNA, and covalent inhibitor complexes.",
        guidance: "Prepare standardized ligand SMILES and receptor chains for structural co-folding workflows.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-core",
        title: "Cheminformatics Core",
        description: "Computes RDKit physicochemical descriptors (MW, cLogP, TPSA, CNS MPO, SA score) and PAINS/Brenk filters.",
        guidance: "Calculate standardized RDKit descriptors, drug-likeness rules, and medicinal chemistry alerts.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-doc2mol",
        title: "Cheminformatics Doc2Mol",
        description: "Extracts and curates validated chemical structures from patents, literature, and synthesis procedures.",
        guidance: "Convert IUPAC names, Markush tables, and text procedures into canonical RDKit-validated SMILES.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-ml",
        title: "Cheminformatics ML",
        description: "Trains, benchmarks, and evaluates predictive SAR and QSAR/ADMET models for chemical series.",
        guidance: "Use scaffold splits, Morgan fingerprints, and calibrated validation metrics when building QSAR/ADMET models.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-physics",
        title: "Cheminformatics Physics",
        description: "Simulates 3D molecular physics, conformer ensembles, and CADD workflows.",
        guidance: "Generate 3D ETKDG conformers, optimize force-field geometries, and evaluate pH-dependent protonation states.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "cheminformatics-reactions",
        title: "Cheminformatics Reactions",
        description: "Proposes and models organic reactions, retrosynthesis, and multi-step synthesis routes.",
        guidance: "Validate reaction SMARTS, atom mapping, regioselectivity, and multi-step synthetic feasibility.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "pubchem-database",
        title: "PubChem Database",
        description: "Query PubChem by name/CID/SMILES, retrieve properties, and run similarity/substructure searches.",
        guidance: "Use PubChem PUG-REST APIs to fetch canonical CIDs, InChIKeys, safety data, and structural analogs.",
    },
    ScienceSkillSpec {
        plugins: &["chemistry"],
        slug: "rdkit-general",
        title: "RDKit General & 2D Depictions",
        description: "Generates 2D chemical structure depictions (PNG/SVG), interactive HTML compound grids, and standalone visualizations.",
        guidance: "Render publication-quality 2D RDKit depictions, substructure highlights, and interactive comparison grids.",
    },
    // ── Mass Spectrometry ────────────────────────────────────────────────────
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "adduct-mass",
        title: "ESI Adduct Mass Conversion",
        description: "Converts between observed precursor m/z and neutral monoisotopic mass across 49 ESI adducts.",
        guidance: "Calculate exact neutral monoisotopic masses and theoretical adduct m/z values across monomer and multimer ions.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "gnps-spectral-search",
        title: "GNPS Spectral Library Search",
        description: "Searches public GNPS reference libraries via GNPS2 fastMASST for experimental MS2 matches and analogs.",
        guidance: "Query GNPS2 fastMASST with cleaned MS2 peak lists and report cosine scores, mass shifts, and compound annotations.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "magma",
        title: "MAGMa Fragment Annotation",
        description: "Annotates MS2 fragment peaks of a candidate structure (SMILES) with in-silico substructures from MAGMa.",
        guidance: "Run MAGMa bond-cleavage substructure annotation to explain observed MS2 fragment peaks.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "metfrag",
        title: "MetFrag Candidate Ranking",
        description: "Ranks candidate molecular structures for an MS2 fragment spectrum by in-silico fragmentation.",
        guidance: "Retrieve candidate structures from PubChem or custom SMILES and rank them by MetFrag FragmenterScore.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "mona-spectral-search",
        title: "MoNA Spectral Library Search",
        description: "Searches MassBank of North America (MoNA) reference spectra and ranks matches by bipartite cosine similarity.",
        guidance: "Query MoNA REST APIs within precursor m/z and polarity windows and score matches locally.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "neutral-loss-lookup",
        title: "Neutral Loss Lookup",
        description: "Matches m/z differences in a tandem mass spectrum against curated closed-shell neutral losses.",
        guidance: "Screen precursor-to-fragment and fragment-to-fragment neutral losses against MS2Analyzer reference tables.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "rdkit-smiles-validation",
        title: "RDKit SMILES Validation",
        description: "Validates a SMILES structure with RDKit and reports canonical SMILES, molecular formula, mass, and RDBE.",
        guidance: "Canonicalize candidate SMILES and verify monoisotopic mass, formula agreement, ring counts, and RDBE.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "sirius",
        title: "SIRIUS Formula & Fragmentation Trees",
        description: "Ranks candidate molecular formulas for singly charged MS2 precursor ions and annotates fragmentation trees.",
        guidance: "Invoke SIRIUS to predict molecular formulas and explain fragment-peak ion formulas cleanly.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "spectral-coverage",
        title: "Spectral Coverage Evaluation",
        description: "Computes the fraction of observed MS2 peaks (by peak count and summed intensity) explained by a candidate.",
        guidance: "Compare candidate structures quantitatively using explained peak count and total intensity coverage.",
    },
    ScienceSkillSpec {
        plugins: &["mass-spectrometry"],
        slug: "spectrum-preprocessing",
        title: "MS2 Spectrum Preprocessing",
        description: "Cleans and validates an MS2 fragment peak list using matchms (windowing, noise cut-off, deduplication).",
        guidance: "Preprocess raw MS2 peak lists cleanly without guessing missing precursor m/z, adduct, or polarity metadata.",
    },
];

fn render_skill_markdown(spec: &ScienceSkillSpec) -> String {
    format!(
        "---\nname: {}\ndescription: {}\n---\n{}\n\n# {}\n\n{}\n",
        spec.slug, spec.description, MANAGED_SKILL_MARKER, spec.title, spec.guidance
    )
}

fn is_managed_skill_file(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .map(|text| text.contains(MANAGED_SKILL_MARKER))
        .unwrap_or(false)
}

fn sync_skill_root(skills_root: &Path, enabled: &HashSet<&str>) -> Result<()> {
    for spec in SCIENCE_SKILLS {
        let dir = skills_root.join(spec.slug);
        let file = dir.join("SKILL.md");
        let is_active = spec
            .plugins
            .iter()
            .any(|plugin| enabled.contains(*plugin));
        if is_active {
            if file.exists() && !is_managed_skill_file(&file) {
                continue;
            }
            std::fs::create_dir_all(&dir)?;
            let desired = render_skill_markdown(spec);
            if std::fs::read_to_string(&file).ok().as_deref() != Some(desired.as_str()) {
                std::fs::write(&file, desired)?;
            }
        } else if file.exists() && is_managed_skill_file(&file) {
            let _ = std::fs::remove_file(&file);
            let _ = std::fs::remove_dir(&dir);
        }
    }
    Ok(())
}

/// Synchronize managed Science `SKILL.md` files for both Claude Code and Codex, in the folders `homes` names.
pub fn sync_runtime_in(homes: &Homes, enabled_plugins: &[String]) -> Result<()> {
    let enabled: HashSet<&str> = enabled_plugins.iter().map(String::as_str).collect();
    sync_skill_root(&homes.claude_dir.join("skills"), &enabled)?;
    sync_skill_root(&homes.codex_dir.join("skills"), &enabled)?;
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn science_sync_runtime(enabled_plugins: Vec<String>) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        sync_runtime_in(&Homes::current()?, &enabled_plugins)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn plugin_api_keys_list() -> CmdResult<Vec<PluginApiKeyView>> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<PluginApiKeyView>> {
        let store = Keychain;
        list_api_keys_in(&store)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn plugin_api_key_save(
    provider_id: String,
    api_key: String,
) -> CmdResult<Vec<PluginApiKeyView>> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<PluginApiKeyView>> {
        let store = Keychain;
        save_api_key_in(&store, &provider_id, &api_key)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn plugin_api_key_remove(provider_id: String) -> CmdResult<Vec<PluginApiKeyView>> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<PluginApiKeyView>> {
        let store = Keychain;
        remove_api_key_in(&store, &provider_id)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syncs_science_skills_and_handles_shared_utilities_across_plugins() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        let enabled = vec![
            "scientific-literature".to_string(),
            "chemistry".to_string(),
            "mass-spectrometry".to_string(),
        ];
        sync_runtime_in(&Homes::in_home(home), &enabled).unwrap();

        for slug in [
            "citation-checker",
            "pubmed-database",
            "rdkit-general",
            "sirius",
            "uv",
            "credentials",
        ] {
            assert!(
                home.join(".claude/skills").join(slug).join("SKILL.md").is_file(),
                "missing claude skill {slug}"
            );
            assert!(
                home.join(".codex/skills").join(slug).join("SKILL.md").is_file(),
                "missing codex skill {slug}"
            );
        }

        // Disabling chemistry removes chemistry-only skills but keeps shared pubmed-database & uv for literature.
        sync_runtime_in(&Homes::in_home(home), &["scientific-literature".to_string()]).unwrap();
        assert!(!home.join(".claude/skills/rdkit-general/SKILL.md").exists());
        assert!(!home.join(".claude/skills/sirius/SKILL.md").exists());
        assert!(home.join(".claude/skills/pubmed-database/SKILL.md").is_file());
        assert!(home.join(".claude/skills/uv/SKILL.md").is_file());

        // Disabling all Science plugins removes everything managed.
        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        assert!(!home.join(".claude/skills/pubmed-database/SKILL.md").exists());
        assert!(!home.join(".codex/skills/uv/SKILL.md").exists());
    }

    #[test]
    fn preserves_user_authored_science_skills() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();

        let custom_skill = home.join(".claude/skills/rdkit-general/SKILL.md");
        std::fs::create_dir_all(custom_skill.parent().unwrap()).unwrap();
        std::fs::write(&custom_skill, "# My custom RDKit workflow\n").unwrap();

        sync_runtime_in(&Homes::in_home(home), &["chemistry".to_string()]).unwrap();
        assert_eq!(
            std::fs::read_to_string(&custom_skill).unwrap(),
            "# My custom RDKit workflow\n"
        );

        sync_runtime_in(&Homes::in_home(home), &[]).unwrap();
        assert!(custom_skill.is_file());
    }

    #[test]
    fn saves_masks_and_removes_plugin_api_keys_in_secret_store() {
        use std::collections::HashMap;
        use std::sync::Mutex;

        struct MemoryStore(Mutex<HashMap<(String, String), Vec<u8>>>);
        impl SecretStore for MemoryStore {
            fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>> {
                Ok(self
                    .0
                    .lock()
                    .unwrap()
                    .get(&(service.to_string(), account.to_string()))
                    .cloned())
            }
            fn set(&self, service: &str, account: &str, value: &[u8]) -> Result<()> {
                self.0
                    .lock()
                    .unwrap()
                    .insert((service.to_string(), account.to_string()), value.to_vec());
                Ok(())
            }
            fn delete(&self, service: &str, account: &str) -> Result<()> {
                self.0
                    .lock()
                    .unwrap()
                    .remove(&(service.to_string(), account.to_string()));
                Ok(())
            }
        }

        let store = MemoryStore(Mutex::new(HashMap::new()));
        assert!(list_api_keys_in(&store).unwrap().is_empty());

        let after_save = save_api_key_in(&store, "ncbi", "abcd1234567890wxyz").unwrap();
        assert_eq!(after_save.len(), 1);
        assert_eq!(after_save[0].provider_id, "ncbi");
        assert_eq!(after_save[0].masked_key, "abcd…wxyz");

        let after_second = save_api_key_in(&store, "openalex", "oa_secret_987654").unwrap();
        assert_eq!(after_second.len(), 2);

        let after_remove = remove_api_key_in(&store, "ncbi").unwrap();
        assert_eq!(after_remove.len(), 1);
        assert_eq!(after_remove[0].provider_id, "openalex");
    }

    #[test]
    fn writes_only_into_the_folders_that_are_set() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let claude = dir.path().join("claude-work");
        let codex = dir.path().join("codex-work");
        std::fs::create_dir_all(&home).unwrap();
        let homes = Homes::at(home.clone(), Some(claude.clone()), Some(codex.clone()), dir.path().join("backups"));

        sync_runtime_in(&homes, &["chemistry".to_string()]).unwrap();
        assert!(claude.join("skills/rdkit-general/SKILL.md").is_file());
        assert!(codex.join("skills/rdkit-general/SKILL.md").is_file());

        sync_runtime_in(&homes, &[]).unwrap();
        assert!(!claude.join("skills/rdkit-general/SKILL.md").exists());
        assert!(!codex.join("skills/rdkit-general/SKILL.md").exists());
        assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0, "the standard folders are left alone");
    }
}
