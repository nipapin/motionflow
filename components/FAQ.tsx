"use client";

import Image from "next/image";
import { useState } from "react";
import { Captions, Clapperboard, Download, Mail, Minus, PlayCircle, Plus, ShoppingBag, Wrench } from "lucide-react";
import { useSpunkramLanguage } from "@/components/spunkram-language";
import { howToUseYouTubeId } from "@/lib/data";
import { faqGroups } from "@/lib/spunkram-faq";

const icons = [Download, ShoppingBag, Captions, Clapperboard, Wrench];

export function FAQ() {
  const { t } = useSpunkramLanguage();
  const [beforeEmail, afterEmail] = t("or directly by {email}").split("{email}");
  const [topic, setTopic] = useState(0);
  const [open, setOpen] = useState<number | null>(0);

  return (
    <section id="faq" aria-labelledby="faq-heading" className="relative scroll-mt-24 pb-16 pt-6">
      <div className="mx-auto max-w-6xl px-5 sm:px-8">
        <h2 id="faq-heading" className="text-center text-2xl font-semibold tracking-tight text-foreground sm:text-3xl md:text-4xl">
          {t("Frequently asked questions")}
        </h2>
        <div className="mt-8 grid items-start gap-5 md:mt-10 md:grid-cols-[15rem_1fr] lg:gap-10">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-1">
            {faqGroups.map(({ title }, i) => {
              const Icon = icons[i];
              return (
                <button
                  key={title}
                  type="button"
                  aria-pressed={topic === i}
                  aria-controls="faq-questions"
                  onClick={() => {
                    if (topic !== i) {
                      setTopic(i);
                      setOpen(0);
                    }
                  }}
                  className={`flex cursor-pointer items-center gap-2 rounded-xl max-md:last:col-span-2 max-md:last:justify-center border px-3 py-3 text-left text-sm font-medium md:gap-3 md:px-4 md:py-4 md:text-base ${
                    topic === i
                      ? "border-brand-400/40 bg-brand-violet text-white"
                      : "border-line text-muted hover:bg-surface-2 hover:text-foreground"
                  }`}
                >
                  <Icon aria-hidden size={18} className="shrink-0" />
                  {t(title)}
                </button>
              );
            })}
          </div>
          <div id="faq-questions" className="card relative min-w-0 divide-y divide-line rounded-2xl px-4 sm:px-6">
            {faqGroups[topic].items.map(({ question, answer, image, seconds, email }, i) => {
              const expanded = open === i;
              const Toggle = expanded ? Minus : Plus;
              return (
                <div key={question}>
                  <h3>
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-controls={`faq-answer-${i}`}
                      onClick={() => setOpen(expanded ? null : i)}
                      className="flex w-full cursor-pointer items-center justify-between gap-4 py-5 text-left font-medium text-foreground hover:text-brand-400"
                    >
                      {t(question)}
                      <Toggle aria-hidden size={19} className={expanded ? "shrink-0 text-brand-400" : "shrink-0 text-muted"} />
                    </button>
                  </h3>
                  <div id={`faq-answer-${i}`} hidden={!expanded}>
                    <div className="space-y-4 pb-6 text-[15px] leading-relaxed text-muted">
                      {answer.map(line => (
                        <p key={line}>
                          {t(line).split("**").map((part, index) =>
                            index % 2 ? <strong key={index} className="text-foreground">{part}</strong> : part
                          )}
                        </p>
                      ))}
                      {expanded && image && (
                        <a href={`/spunkram/faq/${image.file}.webp`} target="_blank" rel="noopener noreferrer" className="block max-w-lg cursor-zoom-in">
                          <Image
                            unoptimized
                            src={`/spunkram/faq/${image.file}.webp`}
                            width={image.width}
                            height={image.height}
                            alt={t(image.alt)}
                            className="w-full rounded-xl border border-line"
                          />
                        </a>
                      )}
                      {seconds && (
                        <a href={`https://www.youtube.com/watch?v=${howToUseYouTubeId}&t=${seconds}s`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 font-medium text-brand-400 hover:underline">
                          <PlayCircle aria-hidden size={18} />
                          {t("Watch tutorial")} · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
                        </a>
                      )}
                      {email && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                          <a href="#contact" className="inline-flex items-center gap-2 rounded-lg bg-brand-violet px-4 py-2.5 font-semibold text-white hover:brightness-110">
                            <Mail aria-hidden size={17} /> {t("Contact us")}
                          </a>
                          <span>
                            {beforeEmail}
                            <a href="mailto:support@spunkram.com" className="font-medium text-brand-400 hover:underline">
                              support@spunkram.com
                            </a>
                            {afterEmail}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
