import { readFile, stat } from "node:fs/promises";
import { extname, basename } from "node:path";
import process from "node:process";
import "dotenv/config";
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { parseFile } from "music-metadata";
import prompts from "prompts";

const USAGE = `Usage: node upload-episode.js <audio.mp3> [cover-image]

Upload a podcast episode to Cloudflare R2.

Arguments:
  audio.mp3       (required) Path to the episode MP3 file.
  cover-image     (optional) Path to a cover image (.jpg/.jpeg/.png/.webp).

Environment (set in .env or your shell):
  R2_ACCOUNT_ID          Cloudflare account ID
  R2_ACCESS_KEY_ID       R2 API token access key ID
  R2_SECRET_ACCESS_KEY   R2 API token secret access key
  R2_BUCKET             R2 bucket name
  R2_ENDPOINT           Optional override (defaults to https://<ACCOUNT_ID>.r2.cloudflarestorage.com)

The script interactively prompts for episode metadata, then uploads:
  episodes/<NNNN>/audio.mp3
  episodes/<NNNN>/cover.<ext>     (only when a cover image is provided)
  episodes/<NNNN>/metadata.json

<NNNN> is the episode number zero-padded to 4 digits (e.g. 0001).
`;

const COVER_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

function fail(message) {
  console.error(`\nError: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }

  const positional = argv.filter((arg) => !arg.startsWith("-"));
  if (positional.length === 0) {
    fail(`No audio file provided.\n\n${USAGE}`);
  }

  const [audioPath, coverPath] = positional;
  return { audioPath, coverPath };
}

function validateEnv(env) {
  const required = [
    "R2_ACCOUNT_ID",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET",
  ];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) {
    fail(
      `Missing required environment variable(s): ${missing.join(", ")}.\n` +
        "Copy .env.example to .env and fill in your R2 credentials."
    );
  }
}

function coverContentType(coverPath) {
  const ext = extname(coverPath).toLowerCase();
  const type = COVER_TYPES[ext];
  if (!type) {
    fail(
      `Unsupported cover image type "${ext}". Use .jpg, .jpeg, .png, or .webp.`
    );
  }
  return type;
}

function localDateString(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function episodeFolderPrefix(episodeNumber) {
  return `episodes/${String(episodeNumber).padStart(4, "0")}`;
}

async function episodeFolderExists(client, bucket, episodeNumber) {
  const prefix = `${episodeFolderPrefix(episodeNumber)}/`;
  const response = await client.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      MaxKeys: 1,
    })
  );
  return (response.Contents?.length ?? 0) > 0;
}

async function promptMetadata(audioPath, coverPath) {
  const onCancel = () => {
    console.log("\nAborted.");
    process.exit(0);
  };

  const audioName = basename(audioPath);

  const episodeNumberResponse = await prompts(
    {
      type: "number",
      name: "episodeNumber",
      message: "Episode number",
      validate: (value) =>
        Number.isInteger(value) && value > 0 ? true : "Enter a positive integer",
    },
    { onCancel }
  );

  const guid = `ep-${String(episodeNumberResponse.episodeNumber).padStart(4, "0")}`;

  const responses = await prompts(
    [
      {
        type: "text",
        name: "title",
        message: "Title",
        validate: (value) => (value.trim() ? true : "Title is required"),
      },
      {
        type: "text",
        name: "recDate",
        message: "Recording date (YYYY-MM-DD)",
        initial: localDateString(),
        validate: (value) =>
          /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
            ? true
            : "Enter a valid date in YYYY-MM-DD format",
      },
      {
        type: "text",
        name: "pubDate",
        message: "Publication date (ISO 8601)",
        initial: new Date().toISOString(),
        validate: (value) =>
          Number.isNaN(Date.parse(value)) ? "Enter a valid ISO 8601 date" : true,
      },
      {
        type: "text",
        name: "descriptionHtml",
        message: "Description (raw HTML)",
        validate: (value) =>
          value.trim() ? true : "Description is required",
      },
    ],
    { onCancel }
  );

  return {
    audioName,
    guid,
    episodeNumber: episodeNumberResponse.episodeNumber,
    season: 1,
    title: responses.title.trim(),
    recDate: responses.recDate.trim(),
    pubDate: responses.pubDate.trim(),
    explicit: false,
    descriptionHtml: responses.descriptionHtml.trim(),
  };
}

async function extractDurationSeconds(audioPath) {
  try {
    const metadata = await parseFile(audioPath);
    if (metadata.format && typeof metadata.format.duration === "number") {
      return Math.round(metadata.format.duration);
    }
  } catch (error) {
    console.warn(
      `\nWarning: could not read duration from "${audioPath}" (${error.message}).`
    );
  }
  const response = await prompts({
    type: "number",
    name: "durationSeconds",
    message: "Could not auto-detect duration. Enter duration in seconds",
    validate: (value) =>
      Number.isInteger(value) && value > 0 ? true : "Enter a positive integer",
  });
  if (!response.durationSeconds) {
    console.log("\nAborted.");
    process.exit(0);
  }
  return response.durationSeconds;
}

function buildMetadata(input, durationSeconds, audioBytes) {
  return {
    guid: input.guid,
    episodeNumber: input.episodeNumber,
    season: input.season,
    title: input.title,
    recDate: input.recDate,
    pubDate: input.pubDate,
    durationSeconds,
    audioBytes,
    explicit: input.explicit,
    hasCustomCover: Boolean(input.coverPath),
    descriptionHtml: input.descriptionHtml,
  };
}

function createClient(env) {
  const endpoint =
    env.R2_ENDPOINT ||
    `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  return new S3Client({
    region: "auto",
    endpoint,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
}

async function putObject(client, bucket, key, body, contentType) {
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );
}

async function main() {
  const { audioPath, coverPath } = parseArgs(process.argv.slice(2));

  const audioExt = extname(audioPath).toLowerCase();
  if (audioExt !== ".mp3") {
    fail(`Audio file must be an .mp3 (got "${audioExt || "no extension"}").`);
  }

  await stat(audioPath).catch(() => fail(`Audio file not found: ${audioPath}`));
  if (coverPath) {
    await stat(coverPath).catch(() => fail(`Cover file not found: ${coverPath}`));
    coverContentType(coverPath);
  }

  validateEnv(process.env);

  const bucket = process.env.R2_BUCKET;
  const client = createClient(process.env);

  const input = await promptMetadata(audioPath, coverPath);
  input.coverPath = coverPath;

  const prefix = episodeFolderPrefix(input.episodeNumber);
  if (await episodeFolderExists(client, bucket, input.episodeNumber)) {
    fail(
      `Episode ${String(input.episodeNumber).padStart(4, "0")} already exists ` +
        `in the bucket (${prefix}/). Aborting upload.`
    );
  }

  const durationSeconds = await extractDurationSeconds(audioPath);
  const audioBytes = (await stat(audioPath)).size;

  const metadata = buildMetadata(input, durationSeconds, audioBytes);
  const metadataJson = JSON.stringify(metadata, null, 2);

  const keys = [
    { key: `${prefix}/audio.mp3`, source: audioPath, contentType: "audio/mpeg" },
    ...(coverPath
      ? [
          {
            key: `${prefix}/cover${extname(coverPath).toLowerCase()}`,
            source: coverPath,
            contentType: coverContentType(coverPath),
          },
        ]
      : []),
    {
      key: `${prefix}/metadata.json`,
      source: null,
      contentType: "application/json",
      body: metadataJson,
    },
  ];

  console.log("\nReady to upload:");
  for (const entry of keys) {
    console.log(`  ${entry.key}`);
  }

  const confirm = await prompts({
    type: "toggle",
    name: "value",
    message: "Upload all files?",
    initial: true,
    active: "yes",
    inactive: "no",
  });
  if (!confirm.value) {
    console.log("\nAborted.");
    process.exit(0);
  }

  for (const entry of keys) {
    const body =
      entry.body ?? (await readFile(entry.source));
    await putObject(client, bucket, entry.key, body, entry.contentType);
    console.log(`  uploaded ${entry.key}`);
  }

  console.log("\nDone. Metadata:\n");
  console.log(metadataJson);
}

main().catch((error) => {
  console.error(`\nError: ${error.message}`);
  process.exit(1);
});
