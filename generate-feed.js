import { readFile, writeFile, mkdir } from "node:fs/promises";
import process from "node:process";
import "dotenv/config";
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

const OUT_DIR = "out";
const OUT_FILE = `${OUT_DIR}/feed.xml`;

const USAGE = `Usage: node generate-feed.js [--dry-run]

Generate an RSS feed (feed.xml) from episode metadata in Cloudflare R2.

Behavior:
  Lists all episodes/*/metadata.json objects, builds an RSS 2.0 + iTunes
  feed using channel config from podcast.json, then uploads it to feed.xml
  at the bucket root (overwriting any existing feed.xml).

Options:
  --dry-run    Build and print the feed, and write out/feed.xml, but do
               not upload to R2.

Environment (set in .env or your shell):
  R2_ACCOUNT_ID          Cloudflare account ID
  R2_ACCESS_KEY_ID       R2 API token access key ID
  R2_SECRET_ACCESS_KEY   R2 API token secret access key
  R2_BUCKET             Target bucket name
  R2_ENDPOINT           Optional override (defaults to https://<ACCOUNT_ID>.r2.cloudflarestorage.com)
  PODCAST_BASE_URL      Public base URL prefixing episode audio/image links (no trailing slash)
`;

const REQUIRED_CONFIG_KEYS = [
  "title",
  "link",
  "description",
  "language",
  "author",
  "ownerEmail",
  "explicit",
  "category",
  "imageUrl",
];

function fail(message) {
  console.error(`\nError: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  return { dryRun: argv.includes("--dry-run") };
}

function validateEnv(env, names) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length > 0) {
    fail(
      `Missing required environment variable(s): ${missing.join(", ")}.\n` +
        "Copy .env.example to .env and fill in your R2 credentials."
    );
  }
}

function createClient(env) {
  const endpoint =
    env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  return new S3Client({
    region: "auto",
    endpoint,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
}

async function loadChannelConfig() {
  let raw;
  try {
    raw = await readFile("podcast.json", "utf8");
  } catch {
    fail(`podcast.json not found in the current directory.`);
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    fail(`Could not parse podcast.json: ${error.message}`);
  }
  const missing = REQUIRED_CONFIG_KEYS.filter(
    (key) => config[key] === undefined || config[key] === null || config[key] === ""
  );
  if (missing.length > 0) {
    fail(`podcast.json is missing required field(s): ${missing.join(", ")}.`);
  }
  return config;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function cdata(value) {
  const safe = String(value).replaceAll("]]>", "]]]]><![CDATA[>");
  return `<![CDATA[${safe}]]>`;
}

function toRfc822(isoDate) {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    fail(`Invalid pubDate "${isoDate}" in an episode.`);
  }
  return date.toUTCString();
}

function secondsToHms(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

async function listEpisodeObjects(client, bucket) {
  const metadataKeys = [];
  const coverKeyByGuid = new Map();
  let continuationToken;
  do {
    const command = new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: "episodes/",
      ContinuationToken: continuationToken,
    });
    const response = await client.send(command);
    for (const object of response.Contents ?? []) {
      const key = object.Key;
      const match = key.match(/^episodes\/([^/]+)\/([^/]+)$/);
      if (!match) {
        continue;
      }
      const [, guid, fileName] = match;
      if (fileName === "metadata.json") {
        metadataKeys.push(key);
      } else if (/^cover\.(jpg|jpeg|png|webp)$/.test(fileName)) {
        coverKeyByGuid.set(guid, key);
      }
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return { metadataKeys, coverKeyByGuid };
}

async function fetchMetadata(client, bucket, key) {
  const command = new GetObjectCommand({ Bucket: bucket, Key: key });
  const response = await client.send(command);
  const body = await response.Body.transformToString();
  return JSON.parse(body);
}

function categoryXml(config) {
  const top = `<itunes:category text="${xmlEscape(config.category)}"`;
  if (config.subcategory) {
    return `${top}><itunes:category text="${xmlEscape(config.subcategory)}"/></itunes:category>`;
  }
  return `${top}/>`;
}

function itemXml(episode, baseUrl, coverKey) {
  const audioUrl = `${baseUrl}/episodes/${episode.guid}/audio.mp3`;
  const lines = [
    `    <item>`,
    `      <title>${xmlEscape(episode.title)}</title>`,
    `      <guid isPermaLink="false">${xmlEscape(episode.guid)}</guid>`,
    `      <link>${xmlEscape(audioUrl)}</link>`,
    `      <description>${cdata(episode.descriptionHtml)}</description>`,
    `      <content:encoded>${cdata(episode.descriptionHtml)}</content:encoded>`,
    `      <pubDate>${toRfc822(episode.pubDate)}</pubDate>`,
    `      <enclosure url="${xmlEscape(audioUrl)}" length="${episode.audioBytes}" type="audio/mpeg"/>`,
    `      <itunes:duration>${secondsToHms(episode.durationSeconds)}</itunes:duration>`,
    `      <itunes:explicit>${episode.explicit ? "true" : "false"}</itunes:explicit>`,
    `      <itunes:season>${episode.season}</itunes:season>`,
    `      <itunes:episode>${episode.episodeNumber}</itunes:episode>`,
    `      <itunes:episodeType>full</itunes:episodeType>`,
  ];
  if (episode.hasCustomCover && coverKey) {
    lines.push(`      <itunes:image href="${xmlEscape(`${baseUrl}/${coverKey}`)}"/>`);
  }
  lines.push(`    </item>`);
  return lines.join("\n");
}

function buildFeed(config, episodes, baseUrl, coverKeyByGuid) {
  const sorted = [...episodes].sort((a, b) => {
    const timeDiff = Date.parse(b.pubDate) - Date.parse(a.pubDate);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return b.episodeNumber - a.episodeNumber;
  });

  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">`,
    `  <channel>`,
    `    <title>${xmlEscape(config.title)}</title>`,
    `    <link>${xmlEscape(config.link)}</link>`,
    `    <description>${xmlEscape(config.description)}</description>`,
    `    <language>${xmlEscape(config.language)}</language>`,
    `    <lastBuildDate>${toRfc822(new Date().toISOString())}</lastBuildDate>`,
    `    <itunes:author>${xmlEscape(config.author)}</itunes:author>`,
    `    <itunes:explicit>${config.explicit ? "true" : "false"}</itunes:explicit>`,
    `    ${categoryXml(config)}`,
    `    <itunes:image href="${xmlEscape(config.imageUrl)}"/>`,
    `    <itunes:owner>`,
    `      <itunes:name>${xmlEscape(config.author)}</itunes:name>`,
    `      <itunes:email>${xmlEscape(config.ownerEmail)}</itunes:email>`,
    `    </itunes:owner>`,
    `    <image>`,
    `      <url>${xmlEscape(config.imageUrl)}</url>`,
    `      <title>${xmlEscape(config.title)}</title>`,
    `      <link>${xmlEscape(config.link)}</link>`,
    `    </image>`,
  ];

  for (const episode of sorted) {
    lines.push(itemXml(episode, baseUrl, coverKeyByGuid.get(episode.guid)));
  }

  lines.push(`  </channel>`, `</rss>`);
  return lines.join("\n") + "\n";
}

async function main() {
  const { dryRun } = parseArgs(process.argv.slice(2));

  validateEnv(process.env, [
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET",
    "PODCAST_BASE_URL",
  ]);

  const config = await loadChannelConfig();
  const baseUrl = process.env.PODCAST_BASE_URL.replace(/\/+$/, "");
  const bucket = process.env.R2_BUCKET;
  const client = createClient(process.env);

  const { metadataKeys, coverKeyByGuid } = await listEpisodeObjects(client, bucket);

  if (metadataKeys.length === 0) {
    console.warn("\nWarning: no episode metadata.json files found under episodes/.");
  }

  const episodes = [];
  for (const key of metadataKeys) {
    try {
      episodes.push(await fetchMetadata(client, bucket, key));
    } catch (error) {
      console.warn(`Warning: skipped ${key} (${error.message}).`);
    }
  }

  const feed = buildFeed(config, episodes, baseUrl, coverKeyByGuid);

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(OUT_FILE, feed, "utf8");
  console.log(`\nGenerated feed with ${episodes.length} episode(s).`);

  if (dryRun) {
    console.log(`Dry run — ${OUT_FILE} written locally, not uploaded.\n`);
    console.log(feed);
    return;
  }

  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: "feed.xml",
      Body: feed,
      ContentType: "application/rss+xml",
    })
  );
  console.log(`Uploaded feed.xml (${feed.length} bytes).\n`);
  console.log(feed);
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  process.exit(1);
});
