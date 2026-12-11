import type {ReactNode} from "react";
import appPackage from "../package.json";
import styles from "./portal-header.module.css";

const pages=[
  ["/workspace","Создание документов"],
  ["/forwarding-orders","Поручения экспедиторам"],
  ["/control","Контроль подписания"],
  ["/statistics","Статистика"],
  ["/edo-settings","ID ЭДО"],
];

export default function PortalHeader({current,children}:{current:string;children?:ReactNode}){
  return <div className={styles.frame}>
    <header className={styles.top}>
      <div className={styles.status}><strong>Рабочее пространство · ЭПД</strong><span>версия {appPackage.version}</span></div>
      <a className={styles.brand} href="/workspace" aria-label="TAGLEX · главная страница портала">TAGLEX</a>
      <div className={styles.actions}>{children||<a href="/workspace#portal-settings" aria-label="Настройки" title="Настройки"><span aria-hidden="true">⚙︎</span></a>}</div>
    </header>
    <nav className={styles.nav} aria-label="Разделы портала">{pages.map(([href,label])=><a href={href} key={href} aria-current={current===href?"page":undefined}>{label}</a>)}</nav>
  </div>;
}
