/// <reference lib="webworker" />

import JSZip from "jszip";

type IgMessage = {
  sender_name?: string;
  timestamp_ms: number;
  content?: string;
  photos?: { uri?: string }[];
  videos?: { uri?: string }[];
  audio_files?: { uri?: string }[];
  reactions?: { reaction?: string }[];
};

type IgExport = {
  participants?: { name?: string }[];
  messages?: IgMessage[];
};

function fixStr(value?: string) {
  if (!value || typeof value !== "string") return value || "";
  try {
    return decodeURIComponent(escape(value));
  } catch {
    return value;
  }
}

self.onmessage = async (event: MessageEvent<{ files: File[] }>) => {
  const files = event.data.files;
  const messages: IgMessage[] = [];
  let participants: string[] = [];
  let jsonCount = 0;
  let zipCount = 0;

  try {
    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".zip")) {
        zipCount += 1;
        self.postMessage({ type: "status", message: "Reading ZIP messages...", detail: file.name });
        const zip = await JSZip.loadAsync(file);
        const entries = Object.values(zip.files).filter((entry) => !entry.dir);
        const jsonEntries = entries.filter((entry) => /message_\d+\.json$/i.test(entry.name) || /messages\/.*\.json$/i.test(entry.name));

        for (let i = 0; i < jsonEntries.length; i += 1) {
          self.postMessage({ type: "status", message: "Parsing messages...", detail: `JSON ${i + 1} of ${jsonEntries.length}` });
          const data = JSON.parse(await jsonEntries[i].async("string")) as IgExport;
          if (Array.isArray(data.messages)) messages.push(...data.messages);
          if (!participants.length && data.participants?.length) {
            participants = data.participants.map((participant) => fixStr(participant.name));
          }
          jsonCount += 1;
        }
      } else if (lower.endsWith(".json")) {
        self.postMessage({ type: "status", message: "Parsing JSON...", detail: file.name });
        const data = JSON.parse(await file.text()) as IgExport;
        if (Array.isArray(data.messages)) messages.push(...data.messages);
        if (!participants.length && data.participants?.length) {
          participants = data.participants.map((participant) => fixStr(participant.name));
        }
        jsonCount += 1;
      }
    }

    self.postMessage({ type: "done", messages, participants, jsonCount, zipCount });
  } catch (error) {
    self.postMessage({ type: "error", error: error instanceof Error ? error.message : "Could not parse the selected backup." });
  }
};
