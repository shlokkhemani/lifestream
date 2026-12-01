import type { Connector } from "@lifestreamprotocol/connect/sdk";

export const facebook = {
  id: "facebook", product: "facebook", name: "Facebook", vendor: "meta", type: "social", hidden: true,
  records: "Your posts, comments, likes, follows and Messenger threads.",
  sources: [{ id: "facebook:<account>:export", read: "facebook-export", arrives: "upload" }],
  export: {
    recognise: [
      "your_facebook_activity/**/*.json",
      "personal_information/profile_information/profile_information.json",
      "connections/followers/who_you've_followed.json",
    ],
    takes: "Facebook takes minutes to a few days",
    wait: "Minutes to a few days",
    guide: [
      {
        title: "Ask Facebook",
        words: "In Accounts Center, open Your information and permissions › Export your information › Create export, and choose your Facebook profile.",
        open: { label: "Open Accounts Center", url: "https://accountscenter.facebook.com/info_and_permissions/dyi/" },
      },
      { title: "Choose JSON", words: "Choose Export to device, then All available information, date range All time, format JSON and media quality High, and start the export." },
      { title: "Wait for the email", words: "When Facebook emails you, download every zip of the export." },
    ],
    refuses: [{
      members: ["your_facebook_activity/**/*.html", "personal_information/profile_information/profile_information.html"],
      words: "This Facebook download is in HTML. Ask Facebook again and choose JSON as the format.",
    }],
  },
} satisfies Connector;
