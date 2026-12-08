export const SPUNKRAM_CONTACT_TOPICS = [
  "Support",
  "Suggestions for improvement",
  "Business inquiries",
] as const;

export type SpunkramContactTopic = (typeof SPUNKRAM_CONTACT_TOPICS)[number];
