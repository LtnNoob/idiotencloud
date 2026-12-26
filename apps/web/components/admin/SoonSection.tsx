"use client";
// Admin-Bereiche der Route /admin/[section]: Dienstzustand, Sicherheit & Anmeldung (Mail-Zugang der Graph).
import { useTranslations } from "next-intl";
import { HealthCard } from "./HealthCard";
import { MailAccessCard } from "./MailAccessCard";
import s from "./Admin.module.css";

export function AdminSection({ section }: { section: string }) {
  const t = useTranslations("admin");
  return (
    <div className={s.page}>
      <div className={s.head}><h1 className="ic-h1">{t(`nav.${section}`)}</h1></div>
      {section === "security" ? <MailAccessCard /> : <HealthCard wide />}
    </div>
  );
}