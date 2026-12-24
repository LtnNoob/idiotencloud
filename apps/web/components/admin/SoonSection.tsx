"use client";
// Admin-Bereich Dienstzustand (einziger Bereich der Route /admin/[section]).
import { useTranslations } from "next-intl";
import { HealthCard } from "./HealthCard";
import s from "./Admin.module.css";

export function AdminSection({ section }: { section: string }) {
  const t = useTranslations("admin");
  return (
    <div className={s.page}>
      <div className={s.head}><h1 className="ic-h1">{t(`nav.${section}`)}</h1></div>
      <HealthCard wide />
    </div>
  );
}