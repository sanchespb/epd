"use client";

import {useEffect,useState} from "react";
import styles from "./toast.module.css";

export default function Toast({message,persistent=false}:{message:string;persistent?:boolean}){
  const [visible,setVisible]=useState(true);
  const [hovered,setHovered]=useState(false);
  const [focused,setFocused]=useState(false);
  useEffect(()=>{
    if(!message||persistent||hovered||focused||!visible)return;
    const timer=window.setTimeout(()=>setVisible(false),6000);
    return()=>window.clearTimeout(timer);
  },[message,persistent,hovered,focused,visible]);
  if(!message||!visible)return null;
  return <aside className={styles.toast} aria-label="Уведомление"
    onMouseEnter={()=>setHovered(true)} onMouseLeave={()=>setHovered(false)}
    onFocus={()=>setFocused(true)} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))setFocused(false);}}
    onKeyDown={event=>{if(event.key==="Escape")setVisible(false);}}>
    <p role="status" aria-live="polite" aria-atomic="true">{message}</p>
    <button type="button" aria-label="Закрыть уведомление" onClick={()=>setVisible(false)}>×</button>
  </aside>;
}
