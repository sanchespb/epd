import styles from "./service-light.module.css";

export type ServiceState="ready"|"updating"|"offline";
export default function ServiceLight({name,state,onRefresh,disabled=false,detail=""}:{name:string;state:ServiceState;onRefresh:()=>void;disabled?:boolean;detail?:string}){
  const status=state==="ready"?"Обновлено":state==="updating"?"Обновляется":"Нет подключения";
  return <div className={styles.service}>
    <span className={styles.identity} role="status" aria-label={`${name}: ${status}`} title={`${name}: ${status}${detail?` · ${detail}`:""}`}><i className={`${styles.light} ${styles[state]}`} aria-hidden="true"/><span>{name}</span></span>
    <button type="button" className={styles.refresh} onClick={onRefresh} disabled={disabled||state==="updating"} aria-label={`Обновить ${name}`} title={`Обновить ${name}`}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17"/></svg></button>
  </div>;
}
