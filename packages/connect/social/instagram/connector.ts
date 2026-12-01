import { works, type Connector } from "@lifestreamprotocol/connect/sdk";

export const instagram = {
  id: "instagram", product: "instagram", name: "Instagram", vendor: "meta", type: "social",
  records: "Your posts, reels, stories, saves, comments, likes and messages.",
  sources: [{ id: "instagram:<account>:export", read: "instagram-export", arrives: "upload" }],
  processing: { photos: works.SOCIAL_PHOTOS, voice: works.CHAT_VOICE },
  export: {
    recognise: [
      "your_instagram_activity/**/*.json",
      "personal_information/personal_information/personal_information.json",
      "connections/followers_and_following/following.json",
    ],
    takes: "Instagram takes minutes to a few days",
    wait: "Minutes to a few days",
    guide: [
      {
        title: "Ask Instagram",
        words: "In Accounts Center, open Your information and permissions › Export your information › Create export, and choose your Instagram profile.",
        open: { label: "Open Accounts Center", url: "https://accountscenter.instagram.com/info_and_permissions/dyi/" },
      },
      { title: "Choose JSON", words: "Choose Export to device, then All available information, date range All time, format JSON and media quality High, and start the export." },
      { title: "Wait for the email", words: "When Instagram emails you, download every zip of the export." },
    ],
    refuses: [{
      members: ["your_instagram_activity/**/*.html", "personal_information/personal_information/personal_information.html"],
      words: "This Instagram download is in HTML. Ask Instagram again and choose JSON as the format.",
    }],
  },
} satisfies Connector;
