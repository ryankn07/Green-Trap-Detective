'use strict';
(() => {
  const dialog=document.getElementById('rules-dialog');
  const close=document.getElementById('rules-close');
  const content=document.getElementById('rules-content');
  if(!dialog||!close||!content)return;
  const compat=window.GreenTrapCompat||{};
  const isOpen=el=>compat.isDialogOpen?compat.isDialogOpen(el):Boolean(el&&el.open);
  const openDlg=el=>compat.openDialog?compat.openDialog(el):el.showModal();
  const closeDlg=el=>compat.closeDialog?compat.closeDialog(el):el.close();
  const focusEl=(el,opts)=>compat.safeFocus?compat.safeFocus(el,opts):el?.focus?.(opts);
  let opener=null;
  document.addEventListener('click',event=>{
    const trigger=event.target.closest('[data-open-rules]');
    if(!trigger||isOpen(dialog))return;
    opener=trigger;
    openDlg(dialog);
    content.scrollTop=0;
    document.documentElement.classList.add('rules-showing');
  });
  close.addEventListener('click',()=>closeDlg(dialog));
  dialog.addEventListener('keydown',event=>{if(event.key==='Escape')event.stopPropagation();});
  dialog.addEventListener('click',event=>{
    if(event.target!==dialog)return;
    const box=dialog.getBoundingClientRect();
    if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)closeDlg(dialog);
  });
  content.addEventListener('click',event=>{
    const link=event.target.closest('.rules-index a');
    if(!link)return;
    const heading=document.getElementById(link.hash.slice(1));
    if(!heading)return;
    event.preventDefault();
    heading.scrollIntoView({block:'start'});
    focusEl(heading,{preventScroll:true});
  });
  dialog.addEventListener('close',()=>{
    document.documentElement.classList.remove('rules-showing');
    // Live room updates replace the lobby button while this dialog stays open.
    const candidates=[document.querySelector('[data-open-rules]'),opener,...document.querySelectorAll('#app button')];
    const target=candidates.find(node=>node?.isConnected&&!node.disabled&&node.getClientRects().length);
    focusEl(target,{preventScroll:true});
    opener=null;
  });
})();
