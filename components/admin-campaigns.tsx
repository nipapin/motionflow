"use client";

import { FilterableTable } from "@/components/ui/filterable-table";

import { useEffect, useRef, useState } from "react";
import { Plus, Mail, Users, Gift, Upload, Check, Play, Pause, ArrowLeft, FileText, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { EMAIL_CAMPAIGN_DRAFT_FORMAT, SUBSCRIPTIONS, type Campaign, type CampaignDraft, type CampaignTemplate } from "@/lib/campaigns/shared";
import { MAX_ACCESS_CAMPAIGN_RECIPIENTS, MAX_EMAIL_CAMPAIGN_RECIPIENTS, MAX_RECIPIENT_SOURCE_BYTES } from "@/lib/campaigns/limits.mjs";
import galTemplate from "@/docs/email-templates/premieregal-course.json";
import galExtension from "@/docs/email-templates/premieregal-course-extension.json";
import { CampaignDeliveryAudience } from "@/components/campaign-delivery-audience";

type Summary={id:string;name:string;status:string;total:number;sent:number;errors:number;created_at:string};
type Preview={kind:string;email:string;subject:string;html:string;text:string};
type Item={id:number;name:string;authorId:number};
const STATUS:Record<string,string>={draft:"Draft",preparing:"Checking",prepared:"Checked",applying:"Granting access",applied:"Access granted",sending:"Sending",completed:"Completed",pending:"Pending",ready:"Ready to send",sent:"Accepted by provider",skipped:"Skipped"};
const skippedAction = (action:string|null) => ["skip_lifetime","skip_owned_item","keep_existing"].includes(action||"");
const selectClass="h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const panel="rounded-2xl border border-border bg-card/50 p-5";
const generic:CampaignTemplate={
  subject:"Your {{product_name}} access is ready",
  text:"Hi {{first_name}},\n\n{{access_summary}}\n\nYour sign-in email: {{account_email}}\n\n{{account_instructions}}\n\n{{access_label}}:\n{{access_url}}\n\nThe Motion Flow Team",
  html:'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:28px 12px;background:#070b14;font-family:Arial,sans-serif;color:#e2e8f0"><FilterableTable role="presentation" cellspacing="0" cellpadding="0" width="100%" style="max-width:560px;margin:auto"><tr><td style="padding:28px;background:#0f172a;border-radius:16px"><p style="color:#93c5fd;font-size:13px">MOTION FLOW</p><h1 style="font-size:28px;line-height:1.2">Your {{product_name}} access is ready</h1><p>Hi {{first_name}},</p><p style="line-height:1.6">{{access_summary}}</p><p>Your sign-in email: <strong>{{account_email}}</strong></p><p style="line-height:1.6">{{account_instructions}}</p><a href="{{access_url}}" style="display:block;padding:16px;background:#2563eb;border-radius:8px;text-align:center;color:white;text-decoration:none">{{access_label}}</a></td></tr></FilterableTable></body></html>',
};
const empty=():CampaignDraft=>({name:"",site_origin:"https://motionflow.pro",grant:{kind:"invite",subscription:"premiere_gal",duration:"year",itemId:null},template:{...generic},extension_template:null,recipients_source:""});
const emptyEmail=():CampaignTemplate=>({subject:"",text:"",html:""});
async function request<T>(path:string,method="GET",body?:unknown):Promise<T> {
  const response=await fetch(`/api/admin/campaigns${path}`,{method,headers:body ? {"Content-Type":"application/json"} : undefined,body:body ? JSON.stringify(body) : undefined});
  const data=await response.json().catch(()=>null);
  if (!response.ok || !data) throw new Error(data?.error || (response.status===413?"The server rejected the size of this request":"Unable to complete this action"));
  return data;
}
const date=(value:string|null)=>value ? new Date(value.includes("T") ? value : value.replace(" ","T")+"Z").toLocaleDateString("en-US",{timeZone:"UTC"}) : "—";
const compactTextarea="h-32 min-h-0 max-h-32 resize-none overflow-auto font-mono text-xs";
const escapePreview=(value:string)=>value.replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]!);

function sampleEmailValues(draft:CampaignDraft,product:string,extension:boolean):Record<string,string> {
  const site=draft.site_origin.replace(/\/$/,"");
  const setup=`${site}/reset-password?email=alex%40example.com&token=PREVIEW_ONLY&source=invite`;
  const expires=draft.grant.duration==="month"?"February 15, 2027":"January 15, 2028";
  return {
    first_name:"Alex",last_name:"Example",email:"alex@example.com",account_email:"alex@example.com",
    product_name:product,duration:draft.grant.duration==="month"?"one month":draft.grant.duration==="year"?"one year":"unlimited access",
    starts_at:"January 15, 2027",expires_at:draft.grant.duration==="unlimited"?"Unlimited":expires,
    login_url:`${site}/`,setup_password_url:extension?"":setup,access_url:extension?`${site}/`:setup,
    access_label:extension?`Open ${product}`:"Set your password",
    account_instructions:extension?"Sign in to your existing account using your usual password or Continue with Google, if that is how you normally sign in.":"We have created your account for you. Set your password using the button below, then sign in with the email address above. This personal link is valid for 7 days. If it expires, use Forgot password on the website.",
    access_summary:draft.grant.kind==="invite"?"Your account is ready.":draft.grant.duration==="unlimited"?`Your ${product} access has no expiration date.`:`Your ${product} access is available through ${expires}.`,
  };
}

function TemplateEditor({title,description,value,previewValues,onChange,disabled}:{title:string;description:string;value:CampaignTemplate;previewValues:Record<string,string>;onChange:(value:CampaignTemplate)=>void;disabled:boolean}) {
  const [error,setError]=useState("");
  const previewHtml = value.html.replace(/\{\{([^{}]+)\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim() || rawKey.slice(-1);
    return Object.hasOwn(previewValues, key) ? escapePreview(previewValues[key]) : match;
  });
  async function load(file:File) {
    try {
      if (file.size>500000) throw new Error("File must be smaller than 500 KB");
      const source=await file.text();
      if (file.name.endsWith(".json")) {
        const template=JSON.parse(source);
        if (!["subject","text","html"].every(key=>typeof template[key]==="string" && template[key].trim())) throw new Error("JSON must contain subject, text, and html");
        onChange({subject:template.subject,text:template.text,html:template.html});
      } else {
        const parsed=new DOMParser().parseFromString(source,"text/html");
        onChange({...value,html:source,text:parsed.body.innerText || parsed.body.textContent || value.text,subject:parsed.title || value.subject});
      }
      setError("");
    } catch(err) {setError(err instanceof Error?err.message:"Unable to read file");}
  }
  return <section className={panel}>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-3"><h3 className="font-semibold">{title}</h3><label className="flex cursor-pointer items-center gap-2 text-xs text-blue-400"><Upload className="h-4 w-4"/>Upload JSON / HTML<input type="file" accept=".json,.html,.htm" className="sr-only" disabled={disabled} onChange={e=>{const file=e.target.files?.[0];if(file)void load(file);e.target.value="";}}/></label></div>
    <p className="mb-4 min-h-10 text-xs leading-5 text-muted-foreground">{description}</p>
    {error && <p role="alert" className="mb-3 text-sm text-red-400">{error}</p>}
    <label className="mb-4 block space-y-2 text-xs text-muted-foreground">Subject<Input value={value.subject} disabled={disabled} onChange={e=>onChange({...value,subject:e.target.value})}/></label>
    <iframe title={`${title} preview`} sandbox="" referrerPolicy="no-referrer" className="h-80 w-full rounded-lg border bg-white sm:h-96" srcDoc={previewHtml}/>
    <p className="mt-2 text-xs text-muted-foreground">Sample preview with fictional details. Check the campaign to see actual recipient messages.</p>
    <details className="mt-4 border-t pt-3">
      <summary className="cursor-pointer text-xs text-muted-foreground">Edit HTML and plain text</summary>
      <div className="mt-3 grid gap-3"><label className="space-y-2 text-xs text-muted-foreground">HTML<Textarea style={{fieldSizing:"fixed"}} className={compactTextarea} value={value.html} disabled={disabled} onChange={e=>onChange({...value,html:e.target.value})}/></label><label className="space-y-2 text-xs text-muted-foreground">Plain text<Textarea style={{fieldSizing:"fixed"}} className={compactTextarea} value={value.text} disabled={disabled} onChange={e=>onChange({...value,text:e.target.value})}/></label></div>
    </details>
  </section>;
}

export function AdminCampaigns() {
  const [list,setList]=useState<Summary[]>([]);
  const [campaign,setCampaign]=useState<Campaign|null>(null);
  const [draft,setDraft]=useState<CampaignDraft|null>(null);
  const [tab,setTab]=useState("setup");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState<string|null>(null);
  const [previews,setPreviews]=useState<Preview[]>([]);
  const [previewIndex,setPreviewIndex]=useState(0);
  const [itemQuery,setItemQuery]=useState("");
  const [items,setItems]=useState<Item[]>([]);
  const [itemName,setItemName]=useState("");
  const stop=useRef(false);
  const savedDraft=useRef<CampaignDraft|null>(null);
  useEffect(()=>()=>{stop.current=true;},[]);
  const refreshList=async()=>setList((await request<{campaigns:Summary[]}>("")).campaigns);
  useEffect(()=>{void refreshList().catch(err=>setError(err.message));},[]);
  useEffect(()=>{
    if (!itemQuery.trim()) {setItems([]);return;}
    const controller=new AbortController();
    const timer=window.setTimeout(()=>{void fetch(`/api/admin/users/items?q=${encodeURIComponent(itemQuery)}`,{signal:controller.signal}).then(r=>r.json()).then(data=>setItems(data.items||[])).catch(()=>{});},250);
    return()=>{clearTimeout(timer);controller.abort();};
  },[itemQuery]);
  const editable=!campaign || campaign.status==="draft";
  const disabled=Boolean(busy) || !editable;
  const emailOnly=draft?.grant.kind==="email";
  async function refresh(id:string,page=1,includeSource=false) {
    const result=await request<Campaign>(`/${id}?page=${page}&source=${includeSource?1:0}`);
    setCampaign(result);
    return result;
  }
  async function open(id:string) {
    setBusy("load");setError("");setPreviews([]);setTab("setup");
    try {
      const loaded=await refresh(id,1,true);
      const {name,site_origin,grant,template,extension_template,recipients_source,delivery,audience}=loaded;
      const loadedDraft={name,site_origin,grant,template,extension_template,recipients_source,delivery,audience};
      savedDraft.current=loadedDraft;
      setDraft(loadedDraft);
      setItemName(grant.kind==="item"?loaded.product_name:"");
    }
    catch(err){setError(err instanceof Error?err.message:"Something went wrong");}
    finally{setBusy(null);}
  }
  async function save() {
    if (!draft) return;
    setBusy("save");setError("");
    try {
      const result=await request<{id:string;duplicates:number;total:number}>(campaign?`/${campaign.id}`:"",campaign?"PUT":"POST",draft);
      savedDraft.current=draft;
      await refresh(result.id);await refreshList();
      setTab("recipients");
    } catch(err){setError(err instanceof Error?err.message:"Something went wrong");}
    finally{setBusy(null);}
  }
  async function run(action:"prepare"|"apply"|"send") {
    if (!campaign) return;
    stop.current=false;setBusy(action);setError("");
    let steps=0;
    try {
      if(action==="prepare" && campaign.status==="draft" && draft && savedDraft.current!==draft) {
        await request(`/${campaign.id}`,"PUT",draft);
        savedDraft.current=draft;
      }
      while(!stop.current) {
        const result=await request<{done:boolean;previews?:Preview[]}>(`/${campaign.id}/${action}`,"POST");
        steps++;
      if (steps%3===0 || result.done) await refresh(campaign.id,campaign.page);
        if (result.done) {
          if(result.previews){setPreviews(result.previews);setPreviewIndex(0);setTab("preview");}
          break;
        }
        if(action==="send")await new Promise(resolve=>window.setTimeout(resolve,650));
      }
      await refresh(campaign.id,campaign.page);await refreshList();
    } catch(err){setError(err instanceof Error?err.message:"Something went wrong");await refresh(campaign.id,campaign.page).catch(()=>{});}
    finally{setBusy(null);}
  }
  async function editAgain() {
    if(!campaign)return;
    setBusy("edit");setError("");
    try{await request(`/${campaign.id}/draft`,"POST");await refresh(campaign.id);await refreshList();}
    catch(err){setError(err instanceof Error?err.message:"Something went wrong");}finally{setBusy(null);}
  }
  async function importRecipients(file:File) {
    if(file.size>MAX_RECIPIENT_SOURCE_BYTES){setError("Recipient list must be at most 8 MB");return;}
    try {
      const source=await file.text();
      setDraft(previous=>previous?{...previous,recipients_source:source,audience:null,delivery:previous.delivery?{...previous.delivery,mailing_list:null}:undefined}:previous);
      setError("");
    } catch {setError("Unable to read the recipient list");}
  }
  async function importEmailDraft(file:File) {
    setBusy("import");setError("");
    try {
      if (file.size>2*MAX_RECIPIENT_SOURCE_BYTES) throw new Error("Campaign draft file is too large");
      const source=JSON.parse(await file.text());
      if (source?.format!==EMAIL_CAMPAIGN_DRAFT_FORMAT || typeof source.name!=="string" || typeof source.site_origin!=="string" || typeof source.recipients_source!=="string") throw new Error("Choose a Motion Flow email campaign draft JSON");
      if (source.recipients_source.length>MAX_RECIPIENT_SOURCE_BYTES) throw new Error("Recipient list must be at most 8 MB");
      const draft=empty();
      const template=source.template;
      setCampaign(null);
      setPreviews([]);
      setTab("setup");
      setDraft({...draft,name:source.name,site_origin:source.site_origin,grant:{...draft.grant,kind:"email"},recipients_source:source.recipients_source,
        template:typeof template?.subject==="string" && typeof template.text==="string" && typeof template.html==="string"
          ? {subject:template.subject,text:template.text,html:template.html} : emptyEmail()});
    } catch (error) {
      setError(error instanceof Error ? error.message : "Unable to read the campaign draft");
    } finally {setBusy(null);}
  }
  async function showRecipientPage(page:number) {
    if (!campaign || busy) return;
    setBusy("recipients");setError("");
    try {await refresh(campaign.id,page);}
    catch (error) {setError(error instanceof Error ? error.message : "Unable to load recipients");}
    finally {setBusy(null);}
  }
  function setGrant(value:Partial<CampaignDraft["grant"]>) {
    setDraft(previous=>{
      if (!previous) return previous;
      const grant={...previous.grant,...value,...(value.kind==="subscription" && previous.grant.duration==="unlimited"?{duration:"year" as const}:{})};
      if (value.kind==="email" && previous.grant.kind!=="email") return {...previous,grant,template:emptyEmail(),extension_template:null,delivery:undefined};
      if (value.kind && previous.grant.kind==="email" && !previous.template.subject.trim()) return {...previous,grant,template:{...generic}};
      return {...previous,grant};
    });
  }
  function galPreset(){setDraft(previous=>previous?{...previous,name:previous.name||"Premiere Gal · course students",site_origin:"https://premieregal.motionflow.pro",grant:{kind:"subscription",subscription:"premiere_gal",duration:"year",itemId:null},template:{...galTemplate},extension_template:{...galExtension}}:previous);}
  const checked=campaign?.checked||0;
  const ready=(campaign?.counts.ready||0)+(campaign?.counts.sending||0)+(campaign?.counts.sent||0);
  const skipped=campaign?.skipped||0;
  const progress=busy==="prepare"?checked:busy==="send"?(campaign?.counts.sent||0)+(campaign?.counts.skipped||0):ready+(campaign?.counts.skipped||0);
  const preview=previews[previewIndex];
  const templateReady=Boolean(draft?.template.subject.trim() && draft.template.text.trim() && draft.template.html.trim());
  const pageCount=campaign?Math.max(1,Math.ceil(campaign.total/campaign.pageSize)):1;
  const previewProduct=draft?.grant.kind==="subscription"?SUBSCRIPTIONS.find(sub=>sub.value===draft.grant.subscription)?.label||"Subscription":draft?.grant.kind==="item"?itemName||campaign?.product_name||"Product":"Motion Flow";

  return <div className="space-y-6">
    <header className="flex flex-wrap items-start justify-between gap-4"><div><p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-blue-400">Administration</p><h1 className="text-3xl font-semibold tracking-tight">Campaigns</h1><p className="mt-2 max-w-xl text-sm text-muted-foreground">Manage recipients, access, and emails in one place.</p></div>{!draft && <div className="flex flex-wrap gap-2"><Button variant="outline" asChild className="focus-within:ring-2 focus-within:ring-ring"><label className="cursor-pointer"><Upload className="mr-2 h-4 w-4"/>Import email draft<input className="sr-only" type="file" accept=".json,application/json" disabled={Boolean(busy)} onChange={event=>{const file=event.target.files?.[0];if(file)void importEmailDraft(file);event.target.value="";}}/></label></Button><Button disabled={Boolean(busy)} onClick={()=>{setCampaign(null);setDraft(empty());setPreviews([]);setTab("setup");setError("");}}><Plus className="mr-2 h-4 w-4"/>Create campaign</Button></div>}</header>
    {error && <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-400">{error}</div>}
    {!draft ? <div className={panel}>
      {!list.length?<div className="py-14 text-center"><Mail className="mx-auto mb-4 h-9 w-9 text-blue-400"/><h2 className="font-medium">Create your first campaign</h2><p className="mt-2 text-sm text-muted-foreground">Invite users or grant them access to subscriptions and products.</p></div>:<div className="overflow-auto"><FilterableTable className="w-full text-left text-sm"><thead className="border-b text-xs text-muted-foreground"><tr><th className="pb-3">Campaign</th><th>Status</th><th>Recipients</th><th>Sent</th><th>Errors</th></tr></thead><tbody>{list.map(row=><tr key={row.id} className="border-b last:border-0"><td data-value={row.name} className="py-4"><button className="text-left font-medium text-blue-400 hover:underline" onClick={()=>void open(row.id)}>{row.name}</button><p className="mt-1 text-xs text-muted-foreground">{date(row.created_at)}</p></td><td>{STATUS[row.status]||row.status}</td><td>{row.total}</td><td>{row.sent||0}</td><td className={Number(row.errors)>0?"text-red-400":"text-muted-foreground"}>{row.errors||0}</td></tr>)}</tbody></FilterableTable></div>}
    </div>:<>
      <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={()=>{setDraft(null);setCampaign(null);setError("");void refreshList();}}><ArrowLeft className="mr-2 h-4 w-4"/>All campaigns</Button><div className="flex items-center gap-3">{campaign?.environment && <span className={campaign.environment==="sandbox"?"rounded-full bg-amber-500/10 px-3 py-1 text-xs text-amber-400":"rounded-full bg-emerald-500/10 px-3 py-1 text-xs text-emerald-400"}>Paddle · {campaign.environment}</span>}<span className="rounded-full border px-3 py-1 text-xs">{STATUS[campaign?.status||"draft"]}</span></div></div>
      {campaign && <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[{icon:Users,label:"Recipients",value:campaign.total},...(emailOnly?[]:[{icon:Gift,label:"Access ready",value:ready},{icon:Users,label:"Skipped / will be skipped",value:skipped}]),{icon:Mail,label:emailOnly||campaign.delivery?.provider==="mailgun"?"Accepted by Mailgun":"Accepted by Resend",value:campaign.counts.sent||0}].map(metric=><div key={metric.label} className={panel}><metric.icon className="mb-3 h-5 w-5 text-blue-400"/><p className="text-3xl font-semibold">{metric.value.toLocaleString("en-US")}</p><p className="mt-1 text-xs text-muted-foreground">{metric.label}</p></div>)}</div>}
      {skipped>0 && <p className="rounded-lg border p-3 text-xs leading-relaxed text-muted-foreground">{skipped} recipient(s) already have permanent access and will be skipped. No bonus access, billing changes, or emails are issued to them.</p>}
      <div className="flex gap-1 border-b">{[{id:"setup",label:"Setup"},{id:"recipients",label:"Recipients"},{id:"preview",label:"Preview"}].map(item=><button key={item.id} onClick={()=>setTab(item.id)} className={`px-4 py-3 text-sm ${tab===item.id?"border-b-2 border-blue-400 text-blue-400":"text-muted-foreground"}`}>{item.label}</button>)}</div>
      {tab==="setup" && <div className="space-y-5">
        {editable && <details className="rounded-xl border border-border px-5 py-4">
          <summary className="cursor-pointer text-sm text-muted-foreground">Use a preset</summary>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
            <p className="max-w-xl text-xs leading-5 text-muted-foreground">The Premiere Gal course preset sets the sign-in site, selects one year of Gal Toolkit MAX access, and replaces both email templates.</p>
            <Button size="sm" variant="outline" disabled={disabled} onClick={galPreset}>Apply Premiere Gal course preset</Button>
          </div>
        </details>}
        <section className={panel}><h2 className="mb-5 font-semibold">What recipients receive</h2><div className="grid gap-5 md:grid-cols-2">
          <label className="space-y-2 text-xs text-muted-foreground">Campaign name<Input placeholder="For example: course student bonus" value={draft.name} disabled={disabled} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
          <label className="space-y-2 text-xs text-muted-foreground">{emailOnly?"Brand":"Sign-in site"}<select className={selectClass} value={draft.site_origin} disabled={disabled} onChange={e=>setDraft({...draft,site_origin:e.target.value})}><option value="https://motionflow.pro">Motion Flow</option><option value="https://premieregal.motionflow.pro">Premiere Gal</option><option value="https://spunkramv2.motionflow.pro">Spunkram</option></select></label>
          <label className="space-y-2 text-xs text-muted-foreground">Campaign type<select className={selectClass} value={draft.grant.kind} disabled={disabled} onChange={e=>setGrant({kind:e.target.value as CampaignDraft["grant"]["kind"]})}><option value="email">Email only</option><option value="invite">Site invitation</option><option value="subscription">Subscription</option><option value="item">Product access</option></select></label>
          {draft.grant.kind==="subscription" && <label className="space-y-2 text-xs text-muted-foreground">Subscription<select className={selectClass} value={draft.grant.subscription} disabled={disabled} onChange={e=>setGrant({subscription:e.target.value})}>{SUBSCRIPTIONS.map(sub=><option key={sub.value} value={sub.value}>{sub.label}</option>)}</select></label>}
          {(draft.grant.kind==="subscription" || draft.grant.kind==="item") && <label className="space-y-2 text-xs text-muted-foreground">Access duration<select className={selectClass} value={draft.grant.duration} disabled={disabled} onChange={e=>setGrant({duration:e.target.value as CampaignDraft["grant"]["duration"]})}><option value="month">1 month</option><option value="year">1 year</option>{draft.grant.kind==="item" && <option value="unlimited">Unlimited</option>}</select></label>}
          {draft.grant.kind==="item" && <div className="space-y-2"><label className="text-xs text-muted-foreground">Product<Input value={itemQuery} placeholder="Product name or ID" disabled={disabled} onChange={e=>setItemQuery(e.target.value)}/></label>{draft.grant.itemId && <p className="text-xs text-blue-400">Selected: {itemName||campaign?.product_name||draft.grant.itemId}</p>}{items.length>0 && <div className="max-h-40 overflow-auto rounded-lg border">{items.map(item=><button key={item.id} className="block w-full px-3 py-2 text-left text-sm hover:bg-foreground/5" disabled={disabled} onClick={()=>{setGrant({itemId:item.id});setItemName(item.name);setItems([]);setItemQuery("");}}>{item.name}<span className="ml-2 text-xs text-muted-foreground">#{item.id}</span></button>)}</div>}</div>}
        </div>{draft.grant.kind==="subscription" && <p className="mt-5 rounded-lg bg-blue-500/10 p-3 text-xs leading-relaxed text-blue-300">Active subscriptions are extended after the current period ends. Paddle renewals are postponed until the bonus access ends, with no additional charge. Canceled subscriptions are not resumed.</p>}</section>
        <CampaignDeliveryAudience key={campaign?.id||"new"} draft={draft} productName={previewProduct} disabled={disabled} testDisabled={Boolean(busy)} onChange={setDraft} onBusyChange={active=>setBusy(active?"audience":null)} />
        <section className={panel}><div className="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 className="font-semibold">Recipient list</h2><label className="flex cursor-pointer items-center gap-2 text-xs text-blue-400"><Upload className="h-4 w-4"/>Upload CSV / TXT<input type="file" accept=".csv,.txt" className="sr-only" disabled={disabled} onChange={e=>{const file=e.target.files?.[0];if(file)void importRecipients(file);e.target.value="";}}/></label></div><Textarea style={{fieldSizing:"fixed"}} className={compactTextarea} placeholder={emailOnly?"Email\nalex@example.com":"Email,First Name,Last Name\nalex@example.com,Alex,Example\n\nOr enter one email per line"} value={draft.recipients_source} disabled={disabled} onChange={e=>setDraft({...draft,recipients_source:e.target.value,audience:null,delivery:draft.delivery?{...draft.delivery,mailing_list:null}:undefined})}/><p className="mt-3 text-xs text-muted-foreground">Up to {(emailOnly?MAX_EMAIL_CAMPAIGN_RECIPIENTS:MAX_ACCESS_CAMPAIGN_RECIPIENTS).toLocaleString("en-US")} recipients. Identical entries are merged.{!emailOnly?" Add an Account Email column if the account address differs from the recipient address.":""}</p></section>
        {!emailOnly && <label className="flex items-center gap-3 text-sm"><input type="checkbox" disabled={disabled} checked={Boolean(draft.extension_template)} onChange={e=>setDraft({...draft,extension_template:e.target.checked?{...generic,subject:"Your {{product_name}} access has been extended"}:null})}/>Use a separate email when extending existing access</label>}
        <div className={draft.extension_template?"grid items-start gap-5 xl:grid-cols-2":""}>
          <TemplateEditor title={emailOnly?"Campaign email":"Welcome & access email"} description={emailOnly?"Add a subject and both versions of the message. Mailgun adds the newsletter unsubscribe link.":"Sent for invitations and new access grants, including existing accounts without active access."} value={draft.template} previewValues={emailOnly?{}:sampleEmailValues(draft,previewProduct,false)} disabled={disabled} onChange={template=>setDraft({...draft,template})}/>
          {draft.extension_template && <TemplateEditor title="Access extension email" description="Sent when a recipient's existing subscription or product access is extended." value={draft.extension_template} previewValues={sampleEmailValues(draft,previewProduct,true)} disabled={disabled} onChange={template=>setDraft({...draft,extension_template:template})}/>}
        </div>
        {!emailOnly && <details className="rounded-lg border p-3"><summary className="cursor-pointer text-xs text-muted-foreground">Available template variables</summary><p className="mt-2 font-mono text-xs leading-6 text-muted-foreground">{"{{first_name}} · {{account_email}} · {{product_name}} · {{duration}} · {{access_summary}} · {{starts_at}} · {{expires_at}} · {{account_instructions}} · {{access_url}} · {{access_label}} · {{login_url}}"}</p></details>}
      </div>}
      {tab==="recipients" && <section className={panel}>{!campaign?<p className="text-sm text-muted-foreground">Save the campaign to check recipients.</p>:<>
        <div className="max-h-[600px] overflow-auto"><FilterableTable className="w-full text-left text-xs">
          <thead className="border-b text-muted-foreground"><tr><th className="pb-3">Recipient</th>{!emailOnly&&<><th>Account</th><th>Grant</th><th>Access until</th></>}<th>Status</th></tr></thead>
          <tbody>{campaign.recipients.map(r=><tr key={r.id} className="border-b align-top last:border-0">
            <td data-value={r.email} className="py-3"><p>{r.email}</p>{r.last_error && <p className="mt-1 max-w-xs text-red-400">{r.last_error}</p>}</td>
            {!emailOnly&&<><td className="py-3"><p>{r.action?(r.created_user?"New account":"Existing account"):"Not checked"}</p>{r.account_email!==r.email && <p className="mt-1 text-muted-foreground">{r.account_email}</p>}</td><td className="py-3">{r.action==="extend_access"?"Extension":r.action==="skip_owned_item"?"Permanent ownership":skippedAction(r.action)?"Lifetime access":r.action==="grant_access"?"New access":r.action==="invite"?"Invitation":"—"}</td><td className="py-3">{r.action && !r.expires_at && draft.grant.kind!=="invite"?"Unlimited":date(r.expires_at)}</td></>}
            <td className="py-3">{r.state==="pending" && skippedAction(r.action)?"Will be skipped":STATUS[r.state]||r.state}</td>
          </tr>)}</tbody>
        </FilterableTable></div>
        {pageCount>1 && <div className="mt-4 flex items-center justify-between gap-3"><p className="text-xs text-muted-foreground">Page {campaign.page} of {pageCount}</p><div className="flex gap-2"><Button variant="outline" size="sm" disabled={Boolean(busy)||campaign.page<=1} onClick={()=>void showRecipientPage(campaign.page-1)}>Previous</Button><Button variant="outline" size="sm" disabled={Boolean(busy)||campaign.page>=pageCount} onClick={()=>void showRecipientPage(campaign.page+1)}>Next</Button></div></div>}
      </>}</section>}
      {tab==="preview" && <section className={panel}>{!previews.length?<div className="py-8 text-center"><FileText className="mx-auto mb-3 h-7 w-7 text-blue-400"/><p className="text-sm text-muted-foreground">{campaign && skipped===campaign.total && skipped>0 && checked===campaign.total?"All recipients already have permanent access. No emails will be sent.":"Click Check and preview emails to see the message."}</p></div>:<>{!emailOnly&&<div className="mb-4 flex flex-wrap gap-2">{previews.map((p,index)=><Button key={p.kind} size="sm" variant={index===previewIndex?"default":"outline"} onClick={()=>setPreviewIndex(index)}>{p.kind==="new"?"New account":p.kind==="extended"?"Extension":"Existing account"}</Button>)}</div>}<p className="mb-1 text-xs text-muted-foreground">To: {preview.email}</p><h3 className="mb-4 font-medium">{preview.subject}</h3><iframe title="Email preview" sandbox="" referrerPolicy="no-referrer" className="h-96 w-full rounded-lg border bg-white" srcDoc={preview.html}/><details className="mt-4"><summary className="cursor-pointer text-xs text-muted-foreground">Plain text</summary><pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap text-xs leading-6">{preview.text}</pre></details><p className="mt-3 text-xs text-muted-foreground">{emailOnly?"Mailgun adds a recipient-specific unsubscribe link at send time.":"Preview links use the inactive PREVIEW_ONLY token. Real tokens are generated when emails are sent."}</p></>}</section>}
      <footer className="z-10 rounded-2xl border bg-background/95 p-4 shadow-lg backdrop-blur lg:sticky lg:bottom-3"><div className="flex flex-wrap items-center justify-between gap-4"><div className="max-w-sm text-xs leading-5 text-muted-foreground">{busy && ["prepare","apply","send"].includes(busy)?<><Loader2 className="mr-2 inline h-4 w-4 animate-spin"/>{busy==="prepare"?"Checking":busy==="send"?"Sending":"Granting access"}: {progress} / {campaign?.total}</>:emailOnly&&!templateReady?"Add the subject, plain text, and HTML before previewing this draft.":<>Leaving this page pauses processing after the current {emailOnly?"batch":"recipient"}. You can resume the campaign later.</>}</div><div className="flex flex-wrap gap-2">{busy && ["prepare","apply","send"].includes(busy)?<Button variant="outline" onClick={()=>{stop.current=true;}}><Pause className="mr-2 h-4 w-4"/>Stop after current {emailOnly?"batch":"recipient"}</Button>:<>
        {editable && <Button disabled={Boolean(busy)} onClick={()=>void save()}>{busy==="save"?<Loader2 className="mr-2 h-4 w-4 animate-spin"/>:<Check className="mr-2 h-4 w-4"/>}Save draft</Button>}
        {campaign && ["preparing","prepared"].includes(campaign.status) && <Button variant="ghost" disabled={Boolean(busy)} onClick={()=>void editAgain()}>Edit</Button>}
        {campaign && ["draft","preparing","prepared"].includes(campaign.status) && <Button variant="outline" disabled={Boolean(busy)||Boolean(emailOnly&&!templateReady)} onClick={()=>void run("prepare")}>Check and preview emails</Button>}
        {campaign && !emailOnly && ["prepared","applying"].includes(campaign.status) && <Button disabled={Boolean(busy)} onClick={()=>void run("apply")}><Gift className="mr-2 h-4 w-4"/>Grant access{campaign.status==="applying"?" · resume":""}</Button>}
        {campaign && [emailOnly?"prepared":"applied","sending"].includes(campaign.status) && <Button disabled={Boolean(busy)} onClick={()=>void run("send")}><Play className="mr-2 h-4 w-4"/>Send emails{campaign.status==="sending"?" · resume":""}</Button>}
      </>}</div></div></footer>
    </>}
  </div>;
}
