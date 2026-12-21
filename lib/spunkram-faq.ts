type Question = {
  question: string;
  answer: string[];
  image?: { file: string; width: number; height: number; alt: string };
  seconds?: number;
  email?: boolean;
};

export const faqGroups: { title: string; items: Question[] }[] = [
  {
    title: "Setup & Sign-In",
    items: [
      {
        question: "How do I install Spunkram and download a pack?",
        answer: [
          "Download the installer for your operating system on the computer you edit on. Close all Adobe apps, run the installer, then open a project.",
          "Go to Window → Extensions → Spunkram Library and sign in to MotionFlow. In Market, click Download on the pack you want. Once installed, its contents appear under Editing.",
        ],
        image: { file: "install", width: 776, height: 430, alt: "Market tab with the Download button below the Free Starter Pack" },
        seconds: 54,
      },
      {
        question: "Which versions of Premiere Pro and After Effects are supported?",
        answer: [
          "Spunkram Library works with stable releases of Premiere Pro and After Effects 2025 or later on Windows and macOS. Beta versions aren’t supported. If you use Premiere Pro 2023 or 2024, update it first.",
        ],
      },
    ],
  },
  {
    title: "Purchases & Access",
    items: [
      {
        question: "I bought a pack through Aniom or AtomX. Do I need to pay again?",
        answer: [
          "No. Aniom is now MotionFlow. Your account and purchases are unchanged. Install the new panel, sign in with the account you used to buy the pack and open Market → Owned. The new panel runs independently of AtomX. The old version is no longer supported.",
        ],
      },
      {
        question: "How is the subscription different from a one-time purchase?",
        answer: [
          "A one-time purchase gives you permanent access to one pack. Premiere Bundle and After Effects Bundle are sold separately. Buying a pack doesn’t increase your AI Tools allowance.",
          "Editor and Editor+AI give you access to the Adobe pack library for as long as your subscription is active.",
        ],
      },
      {
        question: "Can I start for free? Do returning customers get a discount?",
        answer: [
          "The panel is free, and both Premiere Pro and After Effects have a free Starter Pack.",
          "If your Spunkram Library purchase qualifies, sign in to see a banner on this page offering 40% off the first year of the annual Editor+AI plan. The discount doesn’t apply to individual packs.",
        ],
      },
      {
        question: "Can I use multiple computers and edit offline?",
        answer: [
          "You can stay signed in on three devices. When you sign in on a fourth, choose which session to end.",
          "You need an internet connection to add items from the panel. Once they’re in your project, you can edit offline as long as all project files remain accessible.",
        ],
      },
      {
        question: "Is there a commercial license?",
        answer: [
          "Yes. Spunkram subscriptions include a commercial license. For a one-time purchase, your rights depend on the license you select at checkout. Choose **Personal** for non-commercial projects or **Commercial** for paid client work and monetized content.",
        ],
      },
    ],
  },
  {
    title: "Captions & AI Tools",
    items: [
      {
        question: "Can I use Spunkram styles on Adobe captions?",
        answer: [
          "Spunkram styles work only on clips created with Spunkram Captions. They won’t apply to Adobe’s native caption tracks or SRT files imported directly into Adobe.",
          "To restyle existing Spunkram captions, select the clip and open Captions → Load → Styles.",
        ],
        image: { file: "captions", width: 828, height: 510, alt: "Caption style previews in the AI Tools tab" },
        seconds: 578,
      },
      {
        question: "How many generations does my plan include?",
        answer: [
          "Free includes 10 generations once. Editor includes 10 per month and Editor+AI includes 100 per month. With an active Spunkram subscription, you can buy extra generations separately.",
        ],
      },
      {
        question: "How many generations will my captions use?",
        answer: [
          "Each generation covers up to five minutes of selected footage. A range of 5:00 uses one generation, while 5:01 uses two. Check your selected range before you start.",
        ],
      },
    ],
  },
  {
    title: "Editing",
    items: [
      {
        question: "How do I edit a template or replace its media?",
        answer: [
          "Select the template on the Premiere Pro timeline and open Properties. You’ll find the controls the template provides, including media replacement when available. There’s no separate Customizer in the Spunkram panel.",
        ],
        image: { file: "customize", width: 1300, height: 760, alt: "Premiere Pro Properties panel with the title template’s color controls" },
      },
      {
        question: "Does Spunkram work with DaVinci Resolve or Final Cut Pro?",
        answer: [
          "The DaVinci Resolve pack is sold separately and has a free demo. A Premiere pack or Adobe library subscription doesn’t include Resolve. The new Adobe panel’s features aren’t part of the Resolve pack. There are currently no plans for a Final Cut Pro version.",
        ],
      },
    ],
  },
  {
    title: "Troubleshooting",
    items: [
      {
        question: "The panel says the effect was applied. Why is my timeline empty?",
        answer: [
          "Check for MotionFlow Bridge in Premiere Pro. On Windows, open Edit → Preferences → Control Surface. On Mac, open Premiere Pro → Settings → Control Surface. If the bridge is missing, click Add, choose MotionFlow Bridge, restart Premiere Pro and try again.",
          "If the clip is on the timeline but the monitor shows no text, see “Transcription finished. Why can’t I see my captions?” below. For other items, send support a screen recording.",
        ],
      },
      {
        question: "Transcription finished. Why can’t I see my captions?",
        answer: [
          "If Premiere Pro shows Retry placement, click it to insert the captions again without using another generation.",
          "If the clip is on the timeline but the monitor shows no text, duplicate the sequence. In the copy, select the clip and open Captions → Load. If that doesn’t help, send support a screen recording showing the timeline and monitor. Avoid generating again just to test.",
        ],
      },
      {
        question: "Why does Silence Remover leave pauses in my audio?",
        answer: [
          "Try a short range in a copy of your Premiere Pro sequence. Pause sets the shortest gap to remove. Lower it first if short pauses are left untouched.",
          "In keeps audio before the next phrase. Out keeps audio after the previous phrase. Check the cost before running the tool.",
        ],
        image: { file: "silence-remover", width: 990, height: 700, alt: "Pause, In and Out sliders in Silence Remover" },
      },
      {
        question: "Why can’t I find Spunkram in the Extensions menu?",
        answer: [
          "If Window → Extensions is grayed out, open or create a project. If the menu works but Spunkram Library is missing, make sure you’re using Premiere Pro or After Effects CC 2025 or later. Check that installation finished, then restart the app.",
          "Use Update in Spunkram Library to update the panel. Update individual packs in Market.",
        ],
      },
      {
        question: "I clicked Allow. Why am I still signed out?",
        answer: [
          "Check that your browser is signed in to the right MotionFlow account and that the code matches the one in the panel. Click Allow, return to your editor and wait a few seconds. If the panel is still waiting, click inside it. Never share your sign-in code.",
        ],
      },
      {
        question: "Pack installation looks stuck. How long should I wait?",
        answer: [
          "Give it 5–10 minutes. The progress bar can pause while files unpack and fonts install. If it hasn’t moved for about 30 minutes, send support a screenshot of the installation screen.",
        ],
      },
      {
        question: "Why does Market ask me to buy a pack I already own?",
        answer: [
          "Check your account email on the MotionFlow website and in the panel. If either is wrong, sign out on the website first, then in the panel. Sign back in with the email you used for the purchase.",
          "Still missing? Send support that email address and your order number if you have it. Don’t buy the pack again to test it.",
        ],
      },
      {
        question: "What should I include when contacting support?",
        answer: [
          "Include your operating system, Adobe app version, panel version (top right in Settings) and the name of the item. Add the exact error message or a short recording showing what you did, the timeline and the monitor. Leave out passwords and sign-in codes.",
        ],
        email: true,
      },
    ],
  },
];
