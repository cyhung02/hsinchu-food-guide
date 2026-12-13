(() => {
  "use strict";
  const avatar = document.getElementById("lobby-avatar");
  if (!avatar) return;
  const notice = document.getElementById("lobby-greeting");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const guide = document.getElementById("tab-guide");
  const modelDir = new URL("images/lobby/xiaohe/", document.baseURI);
  // Official versioned hosting endpoint; the proprietary Core is not stored in this repository.
  const coreSrc = "https://cubism.live2d.com/sdk-web/core/06/live2dcubismcore.min.js";
  const width = 330, height = 440;
  let visible = false, started = false, frame = 0, greeted = -Infinity, noticeTimer, runtime = null;
  const active = () => visible && !reduced.matches && !document.hidden && guide.classList.contains("active");

  function loadCore() {
    if (window.Live2DCubismCore) return Promise.resolve(window.Live2DCubismCore);
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const timeout = setTimeout(() => { script.remove(); reject(new Error("Core load timeout")); }, 8000);
      script.async = true;
      script.src = coreSrc;
      script.onload = () => { clearTimeout(timeout); resolve(window.Live2DCubismCore); };
      script.onerror = () => { clearTimeout(timeout); script.remove(); reject(new Error("Core blocked")); };
      document.head.append(script);
    });
  }
  async function loadModel() {
    const response = await fetch(new URL("Xiaohe-Rig.moc3.gz", modelDir));
    if (!response.ok || !response.body) throw new Error("Model unavailable");
    return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }
  async function loadTexture(i) {
    const image = new Image();
    image.src = new URL("texture_" + String(i).padStart(2,"0") + ".webp", modelDir);
    await image.decode();
    return image;
  }
  function fit(info) {
    const scale = Math.min(width / info.CanvasWidth, height / info.CanvasHeight);
    return { scale, sx:(width-info.CanvasWidth*scale)/2, sy:height-info.CanvasHeight*scale };
  }
  function glPainter(canvas, m, pages) {
    const gl = canvas.getContext("webgl", { alpha:true, premultipliedAlpha:true, antialias:true });
    if (!gl) return null;
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader,source); gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error("Shader failed");
      return shader;
    };
    const shader = gl.createProgram();
    gl.attachShader(shader, compile(gl.VERTEX_SHADER,
      "attribute vec2 p;attribute vec2 uv;uniform vec4 clip;varying vec2 st;void main(){gl_Position=vec4(p*clip.xy+clip.zw,0.,1.);st=vec2(uv.x,1.-uv.y);}"));
    gl.attachShader(shader, compile(gl.FRAGMENT_SHADER,
      "precision mediump float;uniform sampler2D tex;uniform float opacity;varying vec2 st;void main(){vec4 c=texture2D(tex,st);gl_FragColor=vec4(c.rgb,c.a*opacity);}"));
    gl.linkProgram(shader);
    if (!gl.getProgramParameter(shader,gl.LINK_STATUS)) throw new Error("Shader link failed");
    gl.useProgram(shader);
    const p = gl.getAttribLocation(shader,"p"), uv = gl.getAttribLocation(shader,"uv");
    const opacity = gl.getUniformLocation(shader,"opacity"), clip = gl.getUniformLocation(shader,"clip");
    const {CanvasOriginX:ox,CanvasOriginY:oy,PixelsPerUnit:ppu} = m.canvasinfo;
    const {scale,sx,sy}=fit(m.canvasinfo);
    gl.uniform4f(clip,2*ppu*scale/width,2*ppu*scale/height,2*(ox*scale+sx)/width-1,1-2*(oy*scale+sy)/height);
    gl.uniform1i(gl.getUniformLocation(shader,"tex"),0);
    gl.enableVertexAttribArray(p); gl.enableVertexAttribArray(uv);
    gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA,gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    const texture = pages.map(image => {
      const tex=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,tex);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
      for (const a of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D,a,gl.CLAMP_TO_EDGE);
      for (const a of [gl.TEXTURE_MIN_FILTER,gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D,a,gl.LINEAR);
      return tex;
    });
    const d=m.drawables, order=Array.from({length:d.count},(_,i)=>i).sort((i,j)=>(m.renderOrders || d.renderOrders || d.drawOrders)[i]-(m.renderOrders || d.renderOrders || d.drawOrders)[j]);
    const buf=(target,data,mode)=>{const b=gl.createBuffer();gl.bindBuffer(target,b);gl.bufferData(target,data,mode);return b;};
    const meshes=order.map(i=>({i,p:buf(gl.ARRAY_BUFFER,d.vertexPositions[i],gl.DYNAMIC_DRAW),
      uv:buf(gl.ARRAY_BUFFER,d.vertexUvs[i],gl.STATIC_DRAW),indices:buf(gl.ELEMENT_ARRAY_BUFFER,d.indices[i],gl.STATIC_DRAW)}));
    gl.viewport(0,0,width,height);
    return () => {
      gl.clear(gl.COLOR_BUFFER_BIT);
      for (const mesh of meshes) {
        const {i}=mesh;if(d.opacities[i]<=.001) continue;
        gl.bindTexture(gl.TEXTURE_2D,texture[d.textureIndices[i]]); gl.uniform1f(opacity,d.opacities[i]);
        gl.bindBuffer(gl.ARRAY_BUFFER,mesh.p); gl.bufferSubData(gl.ARRAY_BUFFER,0,d.vertexPositions[i]);gl.vertexAttribPointer(p,2,gl.FLOAT,false,0,0);
        gl.bindBuffer(gl.ARRAY_BUFFER,mesh.uv); gl.vertexAttribPointer(uv,2,gl.FLOAT,false,0,0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,mesh.indices);
        gl.drawElements(gl.TRIANGLES,d.indices[i].length,gl.UNSIGNED_SHORT,0);
      }
    };
  }
  function canvasPainter(canvas, m, pages) {
    const c=canvas.getContext("2d");
    if (!c) return null;
    const {scale,sx,sy}=fit(m.canvasinfo),
      {CanvasOriginX:ox,CanvasOriginY:oy,PixelsPerUnit:ppu}=m.canvasinfo;
    const x=v=>(v*ppu+ox)*scale+sx,y=v=>(-v*ppu+oy)*scale+sy;
    const d=m.drawables, order=Array.from({length:d.count},(_,i)=>i).sort((i,j)=>(m.renderOrders || d.renderOrders || d.drawOrders)[i]-(m.renderOrders || d.renderOrders || d.drawOrders)[j]);
    const staticIndex=d.ids.indexOf("ArtMeshLayer");
    const layer=Object.assign(document.createElement("canvas"),{width,height});
    const lc=layer.getContext("2d");
    function mesh(ctx,i) {
      const pos=d.vertexPositions[i],uv=d.vertexUvs[i],ix=d.indices[i],im=pages[d.textureIndices[i]];
      ctx.globalAlpha=d.opacities[i];
      for(let n=0;n<ix.length;n+=3) {
        const a=2*ix[n],b=2*ix[n+1],j=2*ix[n+2];
        const u=uv[a]*im.width,v=(1-uv[a+1])*im.height,
          du=uv[b]*im.width-u,dv=(1-uv[b+1])*im.height-v,eu=uv[j]*im.width-u,ev=(1-uv[j+1])*im.height-v;
        const p=x(pos[a]),q=y(pos[a+1]),r=x(pos[b]),s=y(pos[b+1]),t=x(pos[j]),w=y(pos[j+1]);
        const det=du*ev-dv*eu;if(Math.abs(det)<1e-6)continue;
        const A=((r-p)*ev-(t-p)*dv)/det,B=((s-q)*ev-(w-q)*dv)/det,C=((t-p)*du-(r-p)*eu)/det,D=((w-q)*du-(s-q)*eu)/det;
        // Expand the clip by a half pixel so Canvas antialiasing does not leave triangle seams.
        const mx=(p+r+t)/3,my=(q+s+w)/3,pt=(X,Y)=>{const h=Math.hypot(X-mx,Y-my)||1;return [X+.54*(X-mx)/h,Y+.54*(Y-my)/h];};
        ctx.save();ctx.beginPath();ctx.moveTo(...pt(p,q));ctx.lineTo(...pt(r,s));ctx.lineTo(...pt(t,w));ctx.closePath();ctx.clip();
        ctx.setTransform(A,B,C,D,p-A*u-C*v,q-B*u-D*v);ctx.drawImage(im,0,0);ctx.restore();
      }
      ctx.globalAlpha=1;
    }
    if (staticIndex>=0) mesh(lc,staticIndex);
    return () => {
      c.clearRect(0,0,width,height);
      for(const i of order) {
        if(d.opacities[i]<=.001) continue;
        if(i===staticIndex)c.drawImage(layer,0,0);else mesh(c,i);
      }
    };
  }
  async function init() {
    if (started || !active()) return;
    started=true;
    avatar.dataset.live2d="loading";
    try {
      if (!("DecompressionStream" in window) || navigator.connection?.saveData) throw new Error("Static mode");
      const [core, bytes, ...pages]=await Promise.all([loadCore(),loadModel(),loadTexture(0),loadTexture(1)]);
      const moc=core?.Moc.fromArrayBuffer(bytes);
      const model=moc&&core.Model.fromMoc(moc);
      if (!model || model.drawables.masks.some(m=>m.length>0)) throw new Error("Incompatible rig");
      let canvas=Object.assign(document.createElement("canvas"),{width,height});
      let painter, backend;
      try { painter=glPainter(canvas,model,pages); if(painter)backend="webgl"; } catch (err) { painter=null; }
      if(!painter) {
        canvas=Object.assign(document.createElement("canvas"),{width,height});
        painter=canvasPainter(canvas,model,pages);backend="canvas";
      }
      if(!painter) throw new Error("No renderer");
      canvas.setAttribute("aria-hidden","true");
      canvas.addEventListener("webglcontextlost",ev=>{ev.preventDefault();avatar.dataset.live2d="fallback";runtime=null;});
      avatar.append(canvas);
      const {ids,values,defaultValues}=model.parameters;
      const params=Object.fromEntries(["ParamAngleX","ParamAngleY","ParamEyeLOpen","ParamEyeROpen","ParamMouthOpenY"].map(id=>[id,ids.indexOf(id)]));
      const set=(key,val)=>{if(params[key]>=0)values[params[key]]=val;};
      runtime={backend,draw(time) {
        values.set(defaultValues);
        const elapsed=time-greeted, hi=elapsed>=0&&elapsed<1050, b=time%5050;
        const wink=b>4760?Math.max(.06,Math.min(1,Math.abs(b-4890)/110)):1;
        set("ParamEyeLOpen",wink);set("ParamEyeROpen",wink);
        set("ParamAngleX",hi?Math.sin(elapsed*Math.PI/1050)*-13:backend==="webgl"?Math.sin(time/1400)*1.65:0);
        set("ParamAngleY",hi?Math.sin(elapsed*Math.PI/1050)*-6:0);
        set("ParamMouthOpenY",hi?.63+.34*Math.sin(elapsed*Math.PI/1050):.62);
        model.update();painter();
      }};
      runtime.draw(performance.now());
      avatar.dataset.renderer=backend;
      avatar.dataset.live2d=reduced.matches?"fallback":"ready";
      sync();
    } catch (err) { avatar.dataset.live2d="fallback"; console.warn("Lobby Live2D:",err.message); }
  }
  let last=0, still=true;
  function tick(time) {
    frame=0;
    if(!active()||!runtime)return;
    const moving=runtime.backend==="webgl"||time-greeted<1100||time%5050>4740;
    if((moving||!still)&&time-last>(runtime.backend==="webgl"?32:62)){runtime.draw(time);last=time;still=!moving;}
    frame=requestAnimationFrame(tick);
  }
  function sync() {
    if(!active()){
      if(frame)cancelAnimationFrame(frame);
      frame=0;
      if(reduced.matches&&runtime)avatar.dataset.live2d="fallback";
      return;
    }
    if(!started){ init(); return; }
    if(runtime){ avatar.dataset.live2d="ready";if(!frame)frame=requestAnimationFrame(tick); }
  }
  avatar.addEventListener("click",()=>{
    greeted=performance.now();notice.hidden=false;clearTimeout(noticeTimer);
    noticeTimer=setTimeout(()=>{notice.hidden=true;},2300);
    sync();
  });
  if ("IntersectionObserver" in window) {
    new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;sync();},{threshold:.06}).observe(avatar);
  } else { visible=true; sync(); }
  new MutationObserver(sync).observe(guide,{attributes:true,attributeFilter:["class"]});
  document.addEventListener("visibilitychange",sync);
  reduced.addEventListener?.("change",sync);
})();
