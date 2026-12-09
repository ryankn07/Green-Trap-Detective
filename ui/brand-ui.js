/* Prefer exact-pixel WebP branding; keep the original PNG usable on failure.
   Also provides zero-dependency compatibility helpers for legacy Safari/iOS and Android WebView. */
(function(root){
  'use strict';

  function fallback(image){
    if(typeof HTMLImageElement!=='undefined'&&!(image instanceof HTMLImageElement))return;
    if(!image||image.tagName!=='IMG')return;
    var picture=image.parentElement;
    if(!picture||(picture.matches?!picture.matches('picture.gi-brand-picture'):picture.tagName!=='PICTURE'||!picture.classList.contains('gi-brand-picture')))return;
    var source=picture.querySelector('source[type="image/webp"]');
    if(source){
      picture.dataset.brandWebpFailed=source.getAttribute('srcset')||'';
      source.remove();
    }else if(!image.dataset.brandLoadFailed){
      image.dataset.brandLoadFailed='1';
    }
  }
  document.addEventListener('error',function(event){fallback(event.target);},true);
  // A cached failed image can finish before this deferred script executes.
  var brandImages=document.querySelectorAll('picture.gi-brand-picture img');
  for(var i=0;i<brandImages.length;i++){
    if(brandImages[i].complete&&!brandImages[i].naturalWidth)fallback(brandImages[i]);
  }
  if(typeof window!=='undefined'){
    window.addEventListener('online',function(){
      var imgs=document.querySelectorAll('picture.gi-brand-picture img');
      for(var j=0;j<imgs.length;j++){
        var img=imgs[j];
        if(img.complete&&!img.naturalWidth){
          img.removeAttribute('data-brand-load-failed');
          var baseSrc=img.getAttribute('src');
          if(baseSrc)img.src=baseSrc;
        }
      }
    });
  }

  // Shared legacy browser compatibility & Web API fallback layer
  var memoryStore=null;
  var storage={
    get:function(key){
      try{
        if(root.sessionStorage){
          var val=root.sessionStorage.getItem(key);
          if(val!==null)return val;
        }
      }catch(_){}
      return memoryStore&&memoryStore.has(key)?memoryStore.get(key):null;
    },
    set:function(key,value){
      var str=String(value);
      try{
        if(root.sessionStorage){root.sessionStorage.setItem(key,str);if(memoryStore)memoryStore.delete(key);return;}
      }catch(_){}
      if(!memoryStore)memoryStore=new Map();
      memoryStore.set(key,str);
    },
    remove:function(key){
      if(memoryStore)memoryStore.delete(key);
      try{if(root.sessionStorage)root.sessionStorage.removeItem(key);}catch(_){}
    }
  };

  function randomUUID(){
    try{
      if(root.crypto&&typeof root.crypto.randomUUID==='function')return root.crypto.randomUUID();
      if(root.crypto&&typeof root.crypto.getRandomValues==='function'){
        var b=new Uint8Array(16);
        root.crypto.getRandomValues(b);
        b[6]=(b[6]&0x0f)|0x40;
        b[8]=(b[8]&0x3f)|0x80;
        var h=[];
        for(var idx=0;idx<16;idx++)h.push((b[idx]+0x100).toString(16).slice(1));
        return h.slice(0,4).join('')+'-'+h.slice(4,6).join('')+'-'+h.slice(6,8).join('')+'-'+h.slice(8,10).join('')+'-'+h.slice(10,16).join('');
      }
    }catch(_){}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,function(c){
      var r=Math.random()*16|0;
      return (c==='x'?r:(r&0x3)|0x8).toString(16);
    });
  }

  function createTimeoutSignal(ms,parentSignal){
    if(typeof AbortController!=='function'){
      return {signal:undefined,cleanup:function(){}};
    }
    var controller=new AbortController();
    var timer=0;
    var onParentAbort=null;
    if(parentSignal){
      if(parentSignal.aborted){
        try{controller.abort(parentSignal.reason);}catch(_){controller.abort();}
      }else if(typeof parentSignal.addEventListener==='function'){
        onParentAbort=function(){
          clearTimeout(timer);
          try{controller.abort(parentSignal.reason);}catch(_){controller.abort();}
        };
        parentSignal.addEventListener('abort',onParentAbort,{once:true});
      }
    }
    if(typeof ms==='number'&&ms>0){
      timer=setTimeout(function(){
        try{
          var err=new Error('TimeoutError');
          err.name='TimeoutError';
          controller.abort(err);
        }catch(_){controller.abort();}
      },ms);
    }
    return {
      signal:controller.signal,
      cleanup:function(){
        clearTimeout(timer);
        if(parentSignal&&onParentAbort&&typeof parentSignal.removeEventListener==='function'){
          parentSignal.removeEventListener('abort',onParentAbort);
        }
      }
    };
  }

  function lastItem(list){
    return list&&list.length?list[list.length-1]:undefined;
  }

  function findLast(list,predicate){
    if(!list)return undefined;
    for(var idx=list.length-1;idx>=0;idx--){
      if(predicate(list[idx],idx,list))return list[idx];
    }
    return undefined;
  }

  function onMediaChange(mql,listener){
    if(!mql||typeof listener!=='function')return function(){};
    if(typeof mql.addEventListener==='function'){
      mql.addEventListener('change',listener);
      return function(){try{mql.removeEventListener('change',listener);}catch(_){}};
    }
    if(typeof mql.addListener==='function'){
      mql.addListener(listener);
      return function(){try{mql.removeListener(listener);}catch(_){}};
    }
    return function(){};
  }

  function safeFocus(el,options){
    if(!el||typeof el.focus!=='function')return;
    try{
      if(options!==undefined)el.focus(options);
      else el.focus();
    }catch(_){
      try{el.focus();}catch(__){}
    }
  }

  function setInert(el,flag){
    if(!el)return;
    var active=Boolean(flag);
    if('inert' in el){
      try{el.inert=active;return;}catch(_){}
    }
    if(el.classList)el.classList.toggle('gi-inert-fallback',active);
    if(active)el.setAttribute('aria-hidden','true');
    else el.removeAttribute('aria-hidden');
  }

  // Fallback modal dialog stack for Safari < 15.4 and older Android WebViews
  var fallbackDialogs=[];
  var fallbackBackdrop=null;
  var fallbackKeyBound=false;

  function syncFallbackDialogLayer(){
    if(!fallbackDialogs.length){
      if(fallbackBackdrop){fallbackBackdrop.remove();fallbackBackdrop=null;}
      document.documentElement.classList.remove('gi-dialog-fallback-locking');
      return;
    }
    if(!fallbackBackdrop||!fallbackBackdrop.isConnected){
      fallbackBackdrop=document.createElement('div');
      fallbackBackdrop.className='gi-dialog-backdrop-fallback';
      fallbackBackdrop.setAttribute('aria-hidden','true');
      fallbackBackdrop.addEventListener('click',function(){
        var top=fallbackDialogs[fallbackDialogs.length-1];
        if(top)closeDialog(top,true);
      });
      document.body.appendChild(fallbackBackdrop);
    }
    document.documentElement.classList.add('gi-dialog-fallback-locking');
    if(!fallbackKeyBound){
      fallbackKeyBound=true;
      document.addEventListener('keydown',function(event){
        if(event.key==='Escape'&&fallbackDialogs.length){
          var top=fallbackDialogs[fallbackDialogs.length-1];
          if(top){
            event.preventDefault();
            closeDialog(top,true);
          }
        }
      });
    }
  }

  function isDialogOpen(dlg){
    return Boolean(dlg&&(dlg.open||dlg.hasAttribute('open')));
  }

  function openDialog(dlg){
    if(!dlg||isDialogOpen(dlg))return;
    if(typeof dlg.showModal==='function'){
      try{dlg.showModal();return;}catch(_){}
    }
    dlg.setAttribute('open','');
    dlg.classList.add('gi-dialog-fallback-open');
    dlg.setAttribute('role',dlg.getAttribute('role')||'dialog');
    dlg.setAttribute('aria-modal','true');
    if(fallbackDialogs.indexOf(dlg)===-1)fallbackDialogs.push(dlg);
    syncFallbackDialogLayer();
  }

  function closeDialog(dlg,fromCancel){
    if(!dlg)return;
    if(typeof dlg.close==='function'&&!dlg.classList.contains('gi-dialog-fallback-open')){
      try{if(dlg.open)dlg.close();return;}catch(_){}
    }
    if(!isDialogOpen(dlg))return;
    if(fromCancel){
      try{
        var cancelEvt=typeof Event==='function'?new Event('cancel',{cancelable:true}):document.createEvent('Event');
        if(!cancelEvt.type)cancelEvt.initEvent('cancel',false,true);
        dlg.dispatchEvent(cancelEvt);
      }catch(_){}
    }
    dlg.removeAttribute('open');
    dlg.classList.remove('gi-dialog-fallback-open');
    var idx=fallbackDialogs.indexOf(dlg);
    if(idx!==-1)fallbackDialogs.splice(idx,1);
    syncFallbackDialogLayer();
    try{
      var closeEvt=typeof Event==='function'?new Event('close'):document.createEvent('Event');
      if(!closeEvt.type)closeEvt.initEvent('close',false,false);
      dlg.dispatchEvent(closeEvt);
    }catch(_){}
  }

  function copyText(text){
    var value=String(text||'');
    if(root.navigator&&root.navigator.clipboard&&typeof root.navigator.clipboard.writeText==='function'&&root.isSecureContext!==false){
      return root.navigator.clipboard.writeText(value).then(function(){return true;}).catch(function(){return legacyCopy(value);});
    }
    return Promise.resolve(legacyCopy(value));
  }

  function legacyCopy(value){
    try{
      var ta=document.createElement('textarea');
      ta.value=value;
      ta.setAttribute('readonly','');
      ta.style.position='fixed';
      ta.style.top='-9999px';
      ta.style.left='-9999px';
      ta.style.opacity='0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try{ta.setSelectionRange(0,value.length);}catch(_){}
      var ok=document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    }catch(_){
      return false;
    }
  }

  function whenFinished(animation,fallbackMs,callback){
    if(typeof callback!=='function')return;
    var done=false;
    var timer=0;
    function finish(){
      if(done)return;
      done=true;
      clearTimeout(timer);
      callback();
    }
    if(!animation){
      finish();
      return;
    }
    if(animation.finished&&typeof animation.finished.then==='function'){
      animation.finished.then(finish,finish);
      return;
    }
    var prevFinish=animation.onfinish;
    var prevCancel=animation.oncancel;
    animation.onfinish=function(e){if(typeof prevFinish==='function')try{prevFinish.call(this,e);}catch(_){}finish();};
    animation.oncancel=function(e){if(typeof prevCancel==='function')try{prevCancel.call(this,e);}catch(_){}finish();};
    timer=setTimeout(finish,Math.max(50,(Number(fallbackMs)||300)+120));
  }

  function isConstrainedNetwork(){
    try{
      var nav=root.navigator;
      var conn=nav&&(nav.connection||nav.mozConnection||nav.webkitConnection);
      if(!conn)return false;
      if(conn.saveData===true)return true;
      var eff=String(conn.effectiveType||'').toLowerCase();
      if(eff==='slow-2g'||eff==='2g')return true;
      if(typeof conn.downlink==='number'&&conn.downlink>0&&conn.downlink<1.2)return true;
    }catch(_){}
    return false;
  }

  function supportsReadableStream(res){
    return Boolean(res&&res.body&&typeof res.body.getReader==='function'&&typeof root.TextDecoder==='function');
  }

  function escapeCSS(value){
    if(root.CSS&&typeof root.CSS.escape==='function')return root.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g,'\\$&');
  }

  var secondaryAssetsLoaded=false;
  var secondaryReady=false;
  var secondaryReadyQueue=[];
  function flushSecondaryReady(){
    if(secondaryReady)return;
    secondaryReady=true;
    var q=secondaryReadyQueue.splice(0,secondaryReadyQueue.length);
    for(var i=0;i<q.length;i++){
      try{q[i]();}catch(_err){}
    }
  }
  function whenSecondaryReady(fn){
    if(typeof fn!=='function')return;
    if(secondaryReady){
      fn();
      return;
    }
    secondaryReadyQueue.push(fn);
  }
  function loadSecondaryAssets(){
    if(secondaryAssetsLoaded)return;
    if(!document.head||!document.getElementById('app')){
      secondaryAssetsLoaded=true;
      flushSecondaryReady();
      return;
    }
    secondaryAssetsLoaded=true;
    var cssHrefs=['/ending.css','/rules.css','/action-fx.css','/lobby-social.css'];
    for(var i=0;i<cssHrefs.length;i++){
      var href=cssHrefs[i];
      if(document.querySelector('link[rel="stylesheet"][href="'+href+'"]'))continue;
      var link=document.createElement('link');
      link.rel='stylesheet';
      link.href=href;
      link.dataset.deferCss='1';
      document.head.appendChild(link);
    }
    var scriptSrcs=[
      '/card-webp-manifest.js',
      '/tutorial-ui.js',
      '/rules-ui.js',
      '/action-fx.js',
      '/ending-ui.js',
      '/motion.js',
      '/lobby-social.js',
      '/card-ui.js'
    ];
    var lastScript=null;
    for(var j=0;j<scriptSrcs.length;j++){
      var src=scriptSrcs[j];
      if(document.querySelector('script[src="'+src+'"]'))continue;
      var script=document.createElement('script');
      script.src=src;
      script.async=false;
      document.head.appendChild(script);
      lastScript=script;
    }
    if(!lastScript){
      flushSecondaryReady();
      return;
    }
    lastScript.addEventListener('load',flushSecondaryReady,{once:true});
    lastScript.addEventListener('error',flushSecondaryReady,{once:true});
  }
  function activateDeferredStyles(){
    var deferredStyles=document.querySelectorAll("link[data-defer-css]");
    for(var d=0;d<deferredStyles.length;d++){
      if(deferredStyles[d].media!=="all")deferredStyles[d].media="all";
    }
    loadSecondaryAssets();
  }
  activateDeferredStyles();

  root.GreenTrapCompat={
    storage:storage,
    randomUUID:randomUUID,
    createTimeoutSignal:createTimeoutSignal,
    lastItem:lastItem,
    findLast:findLast,
    onMediaChange:onMediaChange,
    safeFocus:safeFocus,
    setInert:setInert,
    openDialog:openDialog,
    closeDialog:closeDialog,
    isDialogOpen:isDialogOpen,
    copyText:copyText,
    whenFinished:whenFinished,
    isConstrainedNetwork:isConstrainedNetwork,
    supportsReadableStream:supportsReadableStream,
    escapeCSS:escapeCSS,
    activateDeferredStyles:activateDeferredStyles,
    whenSecondaryReady:whenSecondaryReady
  };
})(typeof window==='undefined'?globalThis:window);
