import { works, type Connector } from "@lifestreamprotocol/connect/sdk";

export const threads = {
  id: "threads", product: "threads", name: "Threads", vendor: "meta", type: "social",
  records: "Your threads, replies, likes and the photos you posted.",
  sources: [{ id: "threads:<account>:export", read: "threads-export", arrives: "upload" }],
  processing: { photos: works.SOCIAL_PHOTOS },
  export: {
    recognise: [
      "threads/threads_and_replies.json",
      "threads/liked_threads.json",
      "threads/personal_information.json",
    ],
    takes: "Threads takes minutes to a few days",
    wait: "Minutes to a few days",
    guide: [
      {
        title: "Ask Threads",
        words: "In Accounts Center, open Your information and permissions › Export your information › Create export, and choose your Threads profile.",
        open: { label: "Open Accounts Center", url: "https://accountscenter.instagram.com/info_and_permissions/dyi/" },
      },
      { title: "Choose JSON", words: "Choose Export to device, then All available information, date range All time, format JSON and media quality High, and start the export." },
      { title: "Wait for the email", words: "When Threads emails you, download the export's zip." },
    ],
    refuses: [{
      members: ["threads/threads_and_replies.html", "threads/liked_threads.html", "threads/personal_information.html"],
      words: "This Threads download is in HTML. Ask Threads again and choose JSON as the format.",
    }],
  },
} satisfies Connector;
