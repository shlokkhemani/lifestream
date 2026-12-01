import { works, type Connector } from "@lifestreamprotocol/connect/sdk";

export const x = {
  id: "x", product: "x", name: "X", vendor: "x", type: "social",
  records: "Your posts, deleted ones X keeps, likes and direct messages.",
  sources: [{ id: "x:<account>:export", read: "x-archive", arrives: "upload" }],
  processing: { photos: works.SOCIAL_PHOTOS },
  export: {
    recognise: ["data/manifest.js", "data/account.js", "data/tweets*.js", "data/deleted-tweets*.js", "data/like*.js", "data/direct-messages*.js"],
    takes: "X takes a day or more",
    wait: "A day or more",
    guide: [
      {
        title: "Ask X",
        words: "On X, open Settings › Your account › Download an archive of your data, confirm your password and press Request archive.",
        open: { label: "Open X’s settings", url: "https://x.com/settings/download_your_data" },
      },
      { title: "Wait for X", words: "When X emails you or tells you in its notifications, download the zip." },
    ],
  },
} satisfies Connector;
