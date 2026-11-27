// Imports reviews into src/data/letterboxd-reviews.json, either from a
// Letterboxd data export (Settings → Data → Export your data), which replaces
// the whole file:
//
//   npm run import:reviews -- ~/Downloads/letterboxd-<user>-<date>.zip
//
// (the export zip, the unzipped folder, or reviews.csv itself), or from the
// RSS feed, which only adds the reviews that are not here yet:
//
//   npm run import:reviews -- --feed
//
// The feed holds the last 50 diary entries, so a review older than that needs
// an export. For each new review, --feed also records in src/data/films.json
// the TMDB id that Letterboxd gives for the film; run npm run fetch:films
// afterwards to fetch its poster, still and directors.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profile } from "../src/data/profile.ts";
import { parseFeedReviews } from "../src/lib/letterboxd.ts";

const input = process.argv[2];
if (!input) {
  console.error(
    "Usage: npm run import:reviews -- <export zip, folder, or reviews.csv | --feed>",
  );
  process.exit(1);
}

const output = new URL("../src/data/letterboxd-reviews.json", import.meta.url);
const filmsFile = new URL("../src/data/films.json", import.meta.url);

const readCsv = (path) => {
  if (statSync(path).isDirectory())
    return readFileSync(join(path, "reviews.csv"), "utf8");
  if (path.endsWith(".zip"))
    return execFileSync("unzip", ["-p", path, "reviews.csv"], {
      encoding: "utf8",
    });
  return readFileSync(path, "utf8");
};

// RFC 4180: quoted fields may contain commas, quotes ("") and line breaks.
const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else value += character;
    } else if (character === '"') quoted = true;
    else if (character === ",") {
      row.push(value);
      value = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
    } else value += character;
  }
  if (value || row.length > 0) rows.push([...row, value]);
  return rows.filter((cells) => cells.some(Boolean));
};

const fromExport = (path) => {
  const [header, ...records] = parseCsv(readCsv(path).replace(/^﻿/, ""));
  const column = (name) => {
    const index = header.indexOf(name);
    if (index === -1) throw new Error(`reviews.csv has no "${name}" column`);
    return index;
  };
  const columns = Object.fromEntries(
    [
      "Date",
      "Name",
      "Year",
      "Letterboxd URI",
      "Rating",
      "Review",
      "Watched Date",
    ].map((name) => [name, column(name)]),
  );

  return records
    .map((cells) => ({
      title: cells[columns.Name],
      year: cells[columns.Year],
      rating: cells[columns.Rating] ? Number(cells[columns.Rating]) : null,
      date: cells[columns.Date],
      watchedDate: cells[columns["Watched Date"]] || cells[columns.Date],
      url: cells[columns["Letterboxd URI"]],
      text: cells[columns.Review].replace(/\r\n?/g, "\n").trim(),
      // The export has no spoiler flag; set it by hand for reviews that need one.
      spoilers: false,
    }))
    .filter((review) => review.title && review.text);
};

const slugify = (value) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// Review pages live at /reviews/<slug>/, so slugs must stay unique.
const taken = new Set();
const uniqueSlug = (title, year) => {
  const base = `${slugify(title) || "review"}-${year}`;
  let slug = base;
  for (let suffix = 2; taken.has(slug); suffix += 1) slug = `${base}-${suffix}`;
  taken.add(slug);
  return slug;
};

const newestFirst = (a, b) =>
  b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
const withSlugs = (reviews) =>
  reviews.map((review) => ({
    slug: uniqueSlug(review.title, review.year),
    ...review,
  }));

if (input === "--feed") {
  const response = await fetch(`${profile.links.letterboxd}rss/`, {
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; alouafi.github.io review import)",
    },
  });
  if (!response.ok) throw new Error(`Letterboxd answered ${response.status}`);
  const current = JSON.parse(readFileSync(output, "utf8"));
  for (const review of current) taken.add(review.slug);
  // The watch date is the same in the export and the feed, unlike the review
  // date, which the feed gives in Letterboxd's time zone.
  const key = (review) =>
    `${review.title}|${review.year}|${review.watchedDate}`;
  const known = new Set(current.map(key));
  const fresh = withSlugs(
    parseFeedReviews(await response.text())
      .filter((review) => review.text && !known.has(key(review)))
      .sort(newestFirst),
  );

  const films = JSON.parse(readFileSync(filmsFile, "utf8"));
  for (const { slug, tmdbId } of fresh)
    if (tmdbId && !films[slug]) films[slug] = { tmdbId, match: "letterboxd" };
  writeFileSync(filmsFile, `${JSON.stringify(films, null, 2)}\n`);

  // Posters and TMDB ids belong in films.json, not with the reviews.
  const added = fresh.map(({ poster, tmdbId, ...review }) => review);
  writeFileSync(
    output,
    `${JSON.stringify([...added, ...current].sort(newestFirst), null, 2)}\n`,
  );
  console.log(
    added.length === 0
      ? "No new reviews in the feed."
      : `Added ${added.length} review${added.length === 1 ? "" : "s"}: ${added.map((review) => `${review.title} (${review.year})`).join(", ")}.`,
  );
} else {
  const reviews = withSlugs(fromExport(input).sort(newestFirst));
  writeFileSync(output, `${JSON.stringify(reviews, null, 2)}\n`);
  console.log(
    `Imported ${reviews.length} reviews (${reviews.at(-1)?.date} to ${reviews[0]?.date}).`,
  );
}

// Formatted here rather than chained in package.json, where npm would hand
// this script's arguments to Prettier.
execFileSync(
  "npx",
  ["prettier", "--write", output.pathname, filmsFile.pathname],
  {
    stdio: "ignore",
  },
);
