import { z } from "zod";
import { campaignAudienceSchema, campaignDeliverySchema } from "./audience-schema";
import { MAX_RECIPIENT_SOURCE_BYTES } from "./limits.mjs";
const template = z.object({subject:z.string().trim().max(250),text:z.string().max(250000),html:z.string().max(250000)});
const completeTemplate = template.refine(value => Boolean(value.subject && value.text.trim() && value.html.trim()),"Each template needs subject, text and HTML");
const siteOrigin = z.string().url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash && ["motionflow.pro","premieregal.motionflow.pro","spunkramv2.motionflow.pro"].includes(url.hostname);
  }, "Choose a Motion Flow public site origin");
const grant = z.object({kind:z.enum(["email","invite","subscription","item"]),subscription:z.enum(["premiere_gal","motionflow_creator","motionflow_creator_ai","spunkram_library","spunkram_ai"]),duration:z.enum(["month","year","unlimited"]),itemId:z.number().int().positive().nullable()});
export const campaignTestSendSchema = z.object({
  to:z.string().trim().email().max(254).transform(value => value.toLowerCase()),
  key:z.string().uuid(), delivery:campaignDeliverySchema,
  site_origin:siteOrigin, grant, template:completeTemplate,
  kind:z.enum(["welcome","extension"]),
  product_name:z.string().trim().min(1).max(250),
});
export const campaignDraftSchema = z.object({
  name:z.string().trim().min(1).max(150),
  site_origin:siteOrigin,
  grant,
  template,extension_template:completeTemplate.nullable(),recipients_source:z.string().min(1).max(MAX_RECIPIENT_SOURCE_BYTES),
  delivery:campaignDeliverySchema.optional(),audience:campaignAudienceSchema.nullable().optional(),
}).refine(value => value.grant.kind !== "item" || value.grant.itemId != null, {message:"Choose an item",path:["grant","itemId"]})
  .refine(value => value.grant.kind !== "subscription" || value.grant.duration !== "unlimited", {message:"Choose one month or one year for a subscription",path:["grant","duration"]});
