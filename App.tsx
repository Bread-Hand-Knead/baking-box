
import React, { useState, useEffect, useMemo, useRef, Component } from 'react';
import { QRCodeCanvas } from 'qrcode.react';
import { 
  auth, db, googleProvider, signInWithPopup, signOut, onAuthStateChanged, User,
  collection, doc, setDoc, getDoc, getDocs, query, where, onSnapshot, updateDoc, deleteDoc,
  functions, httpsCallable
} from './firebase';
import { Marked } from 'marked';
import { motion, AnimatePresence } from 'motion/react';
import { 
  LogOut, LogIn, User as UserIcon, Trash2, Edit2, X, Tag,
  Camera, Image as ImageIcon, Cloud, CloudOff, Menu, CreditCard
} from 'lucide-react';

// AI 解析改由後端 (Cloud Functions) 呼叫 Gemini，金鑰只放在後端，使用者不需要輸入金鑰
const aiGenerateCall = httpsCallable(functions, 'aiGenerate', { timeout: 300000 });

// 專為 AI 知識庫智慧回答建立的 Markdown 解析器，支援內文極簡來源超連結圖示
const aiQaMarked = new Marked({
  breaks: true,
  gfm: true
});

aiQaMarked.use({
  renderer: {
    link(token: any) {
      const href = String(token.href || '').trim();
      const rawText = String(token.text || '').trim();

      const isSourceLink = 
        href.startsWith('source:') || 
        href.startsWith('#note-') || 
        href.startsWith('#recipe-') || 
        href.startsWith('#kn-') || 
        href.startsWith('#rec-') ||
        rawText.includes('來源') ||
        (href.startsWith('#') && href.length > 1 && !href.startsWith('#http'));

      if (isSourceLink) {
        let sourceType = '';
        let sourceId = href;

        if (sourceId.startsWith('source:recipe:')) {
          sourceType = 'recipe';
          sourceId = sourceId.replace('source:recipe:', '');
        } else if (sourceId.startsWith('source:note:')) {
          sourceType = 'note';
          sourceId = sourceId.replace('source:note:', '');
        } else if (sourceId.startsWith('source:')) {
          sourceId = sourceId.replace('source:', '');
        } else if (sourceId.startsWith('#recipe-')) {
          sourceType = 'recipe';
          sourceId = sourceId.replace('#recipe-', '');
        } else if (sourceId.startsWith('#note-')) {
          sourceType = 'note';
          sourceId = sourceId.replace('#note-', '');
        } else if (sourceId.startsWith('#')) {
          sourceId = sourceId.replace('#', '');
        }

        // 清洗來源標題文字，作為懸停提示 (Tooltip)
        let label = rawText.replace(/^\[?來源[:：]?\s*/, '').replace(/\]$/, '').trim();
        if (!label) label = '參考來源';

        // 極簡圖示：食譜顯示 📖，筆記顯示 📄
        const icon = (sourceType === 'recipe' || sourceId.startsWith('rec')) ? '📖' : '📄';

        return `<a href="#${sourceId}" data-source-id="${sourceId}" data-source-type="${sourceType}" class="ai-citation-icon inline-flex items-center justify-center text-[12px] text-orange-600 hover:text-orange-800 bg-orange-50 hover:bg-orange-100 border border-orange-200/80 rounded-md px-1 py-0.5 mx-0.5 -translate-y-0.5 align-baseline cursor-pointer transition-all shadow-2xs active:scale-90 select-none no-underline hover:shadow-xs" title="來源：${label} (點擊定位下方參考資料)"><span class="leading-none select-none">${icon}</span></a>`;
      }

      return `<a href="${href}" target="_blank" rel="noopener noreferrer" class="text-orange-600 hover:text-orange-700 underline font-medium">${rawText}</a>`;
    }
  }
});

const cleanTemp = (tempStr: string): string => {
  if (!tempStr) return '';
  const match = tempStr.match(/\d+/);
  return match ? match[0] : '';
};

const sanitizeBakingStages = (stages: any[] | undefined): BakingStage[] => {
  if (!Array.isArray(stages)) return [];
  
  // 1. 先清洗溫度數據
  const cleaned = stages.map((s: any) => {
    let top = cleanTemp(String(s.topHeat || '').trim());
    let bottom = cleanTemp(String(s.bottomHeat || '').trim());

    // 如果其中一邊有設定溫度，但另一邊為空，則帶入相同溫度
    if (top && !bottom) {
      bottom = top;
    } else if (bottom && !top) {
      top = bottom;
    }

    return {
      ...s,
      topHeat: top,
      bottomHeat: bottom,
      time: String(s.time || '').replace(/mins?\.?/gi, '分鐘').replace(/hrs?\.?/gi, '小時'),
      timeUnit: s.timeUnit || '分鐘'
    };
  });

  // 2. 去重邏輯：若相鄰烘烤階段之名稱、溫度與時間完全一致，自動過濾合併為單一階段
  const uniqueStages: BakingStage[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const current = cleaned[i];
    if (i === 0) {
      uniqueStages.push(current);
    } else {
      const prev = uniqueStages[uniqueStages.length - 1];
      const isDuplicate = 
        String(current.name || '').trim() === String(prev.name || '').trim() &&
        String(current.topHeat || '').trim() === String(prev.topHeat || '').trim() &&
        String(current.bottomHeat || '').trim() === String(prev.bottomHeat || '').trim() &&
        String(current.time || '').trim() === String(prev.time || '').trim() &&
        String(current.timeUnit || '') === String(prev.timeUnit || '');
      
      if (!isDuplicate) {
        uniqueStages.push(current);
      }
    }
  }

  return uniqueStages;
};

// --- 1. 類型定義 (原 types.ts 內容) ---
export enum AppView { LIST, CREATE, EDIT, DETAIL, SCALING, COLLECTION, MANAGE_CATEGORIES, ADMIN }

export interface Ingredient { name: string; amount: string | number; unit: string; isFlour: boolean; percentage?: number | string; }
export interface FermentationStage { name: string; time: string; timeUnit?: '分鐘' | '小時'; temperature: string; humidity: string; note?: string; }
export interface BakingStage { name: string; topHeat: string; bottomHeat: string; time: string; timeUnit?: '分鐘' | '小時'; note: string; }
export interface ExecutionLog { id: string; date: string; rating: number; feedback: string; photoUrl?: string; }
export interface Knowledge { id: string; title: string; content: string; master: string; createdAt: number; image_url?: string; }
export interface Resource { id: string; title: string; url: string; category: string; }

export interface SplitWeight { name: string; weight: string; }

export interface Recipe {
  id: string; title: string; master: string; sourceName?: string; sourceUrl?: string; sourceLinks?: { name: string; url: string; }[]; sourceDate?: string; onlineCourse?: string; sourcePage?: string; sourceNote?: string; recordDate: string;
  category: string; subcategory?: string; description: string; imageUrl: string; ingredients: Ingredient[]; instructions: string[];
  mainSectionName?: string; liquidStarterName?: string; liquidStarterIngredients?: Ingredient[];
  fillingSectionName?: string; fillingIngredients?: Ingredient[];
  decorationSectionName?: string; decorationIngredients?: Ingredient[];
  customSectionName?: string; customSectionIngredients?: Ingredient[];
  sectionsOrder?: string[]; isBakingRecipe: boolean; isTried: boolean;
  fermentationStages?: FermentationStage[]; bakingStages?: BakingStage[];
  notes?: string; tags?: string[]; moldName?: string;
  equipment?: string[]; // 所需器具（不含模具，模具放 moldName）
  doughWeight?: number | string; crustWeight?: number | string; oilPasteWeight?: number | string; fillingWeight?: number | string;
  // 多種麵團／內餡的分割重量：第一種用 doughWeight / fillingWeight（可取名），其他的放在 extra 清單
  doughWeightName?: string; fillingWeightName?: string;
  extraDoughWeights?: SplitWeight[]; extraFillingWeights?: SplitWeight[];
  crustWeightName?: string; oilPasteWeightName?: string;
  extraCrustWeights?: SplitWeight[]; extraOilPasteWeights?: SplitWeight[];
  relatedRecipeIds?: string[];
  quantity?: number; shelfLife?: string; totalDuration?: string; createdAt: number; updatedAt?: number; executionLogs?: ExecutionLog[];
  uid?: string;
  author_id?: string;
  bakingPercentage?: number | string;
}

interface Category { 
  id: string; 
  name: string; 
  order: number; 
  subcategories?: { id: string; name: string; order: number; }[];
}

// --- 2. 內部小組件 (原 components 內容) ---

// --- Related Recipes Section ---
const RelatedRecipesSection: React.FC<{
  currentRecipe: Recipe;
  allRecipes: Recipe[];
  onLink: (recipeId: string, relatedId: string) => void;
  onUnlink: (recipeId: string, relatedId: string) => void;
  onJump: (recipe: Recipe) => void;
}> = ({ currentRecipe, allRecipes, onLink, onUnlink, onJump }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);

  // 排除自己以及已經關聯的食譜
  const filteredOptions = allRecipes.filter(r => 
    r.id !== currentRecipe.id && 
    !(currentRecipe.relatedRecipeIds || []).includes(r.id) &&
    (r.title.toLowerCase().includes(searchTerm.toLowerCase()) || r.master.toLowerCase().includes(searchTerm.toLowerCase()))
  );

  const linkedRecipes = allRecipes.filter(r => (currentRecipe.relatedRecipeIds || []).includes(r.id));

  return (
    <div className="bg-white p-8 rounded-[40px] border-2 border-orange-50 shadow-sm space-y-6 print:hidden">
      <div className="flex justify-between items-center px-2">
        <h3 className="text-xl font-black text-slate-800 flex items-center gap-3">
          <span className="w-2 h-8 bg-orange-500 rounded-full"></span>
          🔗 關聯食譜
        </h3>
        <div className="relative">
          <button 
            onClick={() => setIsDropdownOpen(!isDropdownOpen)}
            className="px-6 py-2.5 bg-orange-50 text-orange-600 rounded-2xl border border-orange-100 font-black text-sm hover:bg-orange-100 transition-all flex items-center gap-2"
          >
            <span>➕ 連結現有食譜</span>
          </button>
          
          {isDropdownOpen && (
            <div className="absolute right-0 mt-3 w-72 bg-white rounded-3xl shadow-2xl border border-orange-100 z-[100] overflow-hidden animate-in fade-in zoom-in-95 duration-200">
              <div className="p-4 border-b border-orange-50 bg-orange-50/20">
                <input 
                  type="text" 
                  placeholder="搜尋食譜或師傅..." 
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full px-4 py-2 bg-white border border-orange-100 rounded-xl text-sm outline-none focus:ring-2 focus:ring-orange-200"
                  autoFocus
                />
              </div>
              <div className="max-h-60 overflow-y-auto p-2 custom-scrollbar">
                {filteredOptions.length > 0 ? (
                  filteredOptions.map(r => (
                    <button 
                      key={r.id}
                      onClick={() => {
                        onLink(currentRecipe.id, r.id);
                        setIsDropdownOpen(false);
                        setSearchTerm('');
                      }}
                      className="w-full text-left px-4 py-3 hover:bg-orange-50 rounded-2xl transition-all flex items-center gap-3 group"
                    >
                      <div className="w-10 h-10 rounded-xl bg-slate-100 overflow-hidden shrink-0 border border-slate-200 group-hover:border-orange-200 transition-all">
                        {r.imageUrl ? <img src={r.imageUrl} className="w-full h-full object-cover" alt={r.title} /> : <RecipeImagePlaceholder variant="thumb" />}
                      </div>
                      <div className="min-w-0">
                        <p className="font-black text-slate-700 text-sm truncate">{r.title}</p>
                        <p className="text-[10px] font-bold text-slate-400">{r.master}</p>
                      </div>
                    </button>
                  ))
                ) : (
                  <p className="p-8 text-center text-sm font-bold text-slate-400 italic">找不要其他配方呢 🥣</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {linkedRecipes.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
          {linkedRecipes.map(r => (
            <div key={r.id} className="group relative bg-orange-50/30 rounded-3xl p-4 border border-orange-100 hover:border-orange-300 hover:bg-orange-50 hover:shadow-lg hover:shadow-orange-100 transition-all">
              <button 
                onClick={() => onJump(r)}
                className="w-full h-full flex items-center gap-4 text-left"
              >
                <div className="w-14 h-14 rounded-2xl overflow-hidden border-2 border-white shadow-sm shrink-0">
                  {r.imageUrl ? <img src={r.imageUrl} className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110" alt={r.title} /> : <RecipeImagePlaceholder variant="thumb" />}
                </div>
                <div className="min-w-0 flex-1">
                  <span className="text-[9px] font-black text-orange-400 uppercase tracking-widest">{r.category}</span>
                  <p className="font-black text-slate-800 text-sm truncate leading-tight group-hover:text-orange-600 transition-colors">{r.title}</p>
                  <p className="text-[10px] font-bold text-slate-500 mt-0.5">{r.master}</p>
                </div>
              </button>
              <button 
                onClick={() => onUnlink(currentRecipe.id, r.id)}
                className="absolute -top-2 -right-2 w-7 h-7 bg-white text-slate-400 hover:text-red-500 border border-slate-200 rounded-full flex items-center justify-center text-xs shadow-md transition-all opacity-0 group-hover:opacity-100 hover:scale-110 z-10"
                title="取消關聯"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="p-12 border-2 border-dashed border-orange-100 rounded-[32px] text-center space-y-3">
          <p className="text-4xl">🖇️</p>
          <p className="text-sm font-bold text-slate-400 italic">目前尚未關聯其他食譜，快去連結關聯的麵種或餡料吧！</p>
        </div>
      )}
    </div>
  );
};
const ConfirmDialog: React.FC<{
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ isOpen, title, message, confirmLabel = "確定", onConfirm, onCancel }) => {
  const [shouldRender, setShouldRender] = useState(isOpen);
  const [isAnimating, setIsAnimating] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setShouldRender(true);
      const timer = setTimeout(() => setIsAnimating(true), 10);
      return () => clearTimeout(timer);
    } else {
      setIsAnimating(false);
      const timer = setTimeout(() => setShouldRender(false), 200);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  if (!shouldRender) return null;

  return (
    <div className={`fixed inset-0 z-[2000] flex items-center justify-center p-4 backdrop-blur-sm transition-all duration-200 ease-out ${isAnimating ? 'bg-black/20 opacity-100' : 'bg-black/0 opacity-0'}`}>
      <div className={`bg-white w-full max-w-sm rounded-[32px] p-8 shadow-2xl border border-orange-50 transition-all duration-200 ease-out ${isAnimating ? 'scale-100 opacity-100' : 'scale-95 opacity-0'}`}>
        <h3 className="text-xl font-black text-slate-800 mb-2">{title}</h3>
        <p className="text-sm text-slate-500 font-bold mb-8 leading-relaxed">{message}</p>
        <div className="flex gap-3">
          <button onClick={onCancel} className="flex-1 py-3 bg-slate-100 text-slate-500 rounded-2xl font-black text-sm hover:bg-slate-200 transition-all">取消</button>
          <button onClick={() => { onConfirm(); onCancel(); }} className="flex-1 py-3 bg-orange-500 text-white rounded-2xl font-black text-sm shadow-lg shadow-orange-100 hover:bg-orange-600 transition-all">{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
};

const AIPreviewModal: React.FC<{
  isOpen: boolean;
  recipes: Partial<Recipe>[];
  onClose: () => void;
  onImport: (recipe: Partial<Recipe>) => void;
  onImportAll: () => void;
  onMerge: () => void;
}> = ({ isOpen, recipes, onClose, onImport, onImportAll, onMerge }) => {
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-[2000] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-300">
        <div className="bg-white w-full max-w-xl rounded-[40px] shadow-2xl overflow-hidden flex flex-col max-h-[85vh] animate-in zoom-in-95 border-4 border-orange-100">
            <div className="p-6 sm:p-8 border-b border-orange-50 bg-orange-50/30 flex justify-between items-start">
                <div>
                   <h3 className="text-2xl font-black text-slate-800 leading-tight">✨ AI 偵測到 {recipes.length} 組配方</h3>
                   <p className="text-xs font-bold text-orange-400 mt-1">我們已自動識別多段內容，請選擇匯入方式</p>
                </div>
                <button onClick={onClose} className="w-10 h-10 bg-white rounded-full shadow-md flex items-center justify-center text-slate-400 hover:text-red-500 transition-all border border-orange-50">✕</button>
            </div>
            <div className="flex-1 overflow-y-auto p-6 space-y-4 custom-scrollbar bg-white">
                {recipes.map((r, idx) => (
                    <div key={idx} className="p-5 bg-orange-50/20 rounded-3xl border border-orange-100 hover:bg-orange-50 transition-all relative group">
                        <div className="flex justify-between items-start mb-2">
                           <h4 className="font-black text-slate-700 flex items-center gap-2">
                             <span className="w-5 h-5 bg-orange-200 rounded-full text-[10px] flex items-center justify-center text-orange-600">#{idx+1}</span>
                             {r.title || '未命名食譜'}
                           </h4>
                           <button onClick={() => onImport(r)} className="px-4 py-1.5 bg-white text-orange-600 border border-orange-200 rounded-xl text-xs font-black shadow-sm hover:bg-orange-500 hover:text-white transition-all">單獨匯入</button>
                        </div>
                        <div className="flex flex-wrap gap-2 items-center mb-2">
                            {(() => {
                               const sections = [
                                 { count: r.ingredients?.length || 0, label: '主材料' },
                                 { count: r.liquidStarterIngredients?.length || 0, label: '發酵種' },
                                 { count: r.fillingIngredients?.length || 0, label: '內餡' },
                                 { count: r.decorationIngredients?.length || 0, label: '裝飾' },
                                 { count: r.fermentationStages?.length || 0, label: '發酵' },
                                 { count: r.bakingStages?.length || 0, label: '烘烤' }
                               ].filter(s => s.count > 0);
                               
                               if (sections.length > 0) {
                                 return (
                                   <div className="flex flex-wrap gap-1">
                                      {sections.map(s => (
                                        <span key={s.label} className="text-[9px] bg-orange-50 text-orange-600 px-1.5 py-0.5 rounded-md font-black border border-orange-100">
                                          {s.label}x{s.count}
                                        </span>
                                      ))}
                                      <span className="text-[10px] bg-blue-50 text-blue-600 px-2 py-0.5 rounded-full font-bold tracking-tight">✨ 偵測到全方資訊</span>
                                   </div>
                                 );
                               }
                               return null;
                            })()}
                            <span className="text-[10px] text-slate-400 font-bold italic line-clamp-1">
                               🥗 {([...(r.ingredients || []), ...(r.liquidStarterIngredients || []), ...(r.fillingIngredients || [])].slice(0, 3).map(i => i.name).join('、'))}...
                            </span>
                        </div>
                        <div className="text-[10px] text-slate-400 font-bold line-clamp-1 italic">📝 步驟預覽: {r.instructions?.[0] || '無內容'}...</div>
                    </div>
                ))}
            </div>
            <div className="p-6 sm:p-8 bg-slate-50 border-t border-slate-100 flex flex-col gap-3">
                <button onClick={onImportAll} className="w-full py-5 bg-orange-500 text-white rounded-[32px] font-black text-base shadow-lg hover:bg-orange-600 transition-all flex items-center justify-center gap-2">
                    <span>✨</span>
                    <span>一鍵全方位歸位 (合併為一個食譜)</span>
                </button>
                <div className="flex gap-3">
                  <button onClick={onClose} className="flex-1 py-4 bg-white border border-slate-200 text-slate-500 rounded-2xl font-black text-sm hover:bg-slate-50 transition-all">取消</button>
                  <button onClick={onMerge} className="flex-1 py-4 bg-orange-50 text-orange-600 border border-orange-100 rounded-2xl font-black text-sm hover:bg-orange-100 transition-all">僅合併預覽</button>
                </div>
            </div>
        </div>
    </div>
  );
};

const Toast: React.FC<{
  isOpen: boolean;
  message: string;
  onClose: () => void;
}> = ({ isOpen, message, onClose }) => {
  const [shouldRender, setShouldRender] = useState(isOpen);
  const [isAnimating, setIsAnimating] = useState(false);
  // 用 ref 記住 onClose，避免畫面每次更新都讓計時重新開始
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const close = () => {
    setIsAnimating(false);
    setTimeout(() => setShouldRender(false), 200);
    onCloseRef.current();
  };

  useEffect(() => {
    if (isOpen) {
      setShouldRender(true);
      const timer = setTimeout(() => setIsAnimating(true), 10);
      // 停留時間：至少 3 秒，字越多停越久（最多 7 秒）
      const duration = Math.min(7000, 3000 + message.length * 60);
      const closeTimer = setTimeout(close, duration);
      return () => {
        clearTimeout(timer);
        clearTimeout(closeTimer);
      };
    }
  }, [isOpen, message]);

  if (!shouldRender) return null;

  return (
    <div className="fixed top-24 left-0 right-0 z-[3000] flex justify-center pointer-events-none px-4">
      <div
        onClick={close}
        title="點一下關閉"
        className={`pointer-events-auto cursor-pointer bg-white/90 backdrop-blur-md border border-emerald-100 px-6 py-3 rounded-2xl shadow-xl flex items-center gap-3 transition-all duration-200 ease-out ${isAnimating ? 'scale-100 opacity-100 translate-y-0' : 'scale-95 opacity-0 translate-y-4'}`}
      >
        <span className="text-lg">{/失敗|錯誤|無法|不能|找不到|上限|太大|太長|太慢|請先/.test(message) ? '⚠️' : '✅'}</span>
        <span className="text-slate-800 font-black text-sm">{message}</span>
        <span className="text-slate-300 text-xs font-black ml-1">✕</span>
      </div>
    </div>
  );
};

const renderHighlightedText = (text: string, isTitle: boolean = false) => {
  if (!text) return null;
  const parts = text.split(/(#[\w\u4e00-\u9fa5]+)/g);
  return parts.map((part, i) => {
    if (part.startsWith('#')) {
      return (
        <span key={i} className="text-[#8B5E3C] font-black tracking-tighter">
          {part}
        </span>
      );
    }
    return part;
  });
};

const NO_PHOTO_FILTER = '📷 沒有照片';

// 點開照片放大看（雙擊／按＋放大，拖曳移動，手機可兩指縮放）
const ImageViewer: React.FC<{ src: string; alt?: string; onClose: () => void }> = ({ src, alt, onClose }) => {
  const [scale, setScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const pinch = useRef<{ dist: number; scale: number } | null>(null);
  const clamp = (v: number) => Math.min(5, Math.max(1, v));
  const zoomTo = (v: number) => {
    const next = clamp(v);
    setScale(next);
    if (next === 1) setPos({ x: 0, y: 0 });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === '+' || e.key === '=') setScale(v => clamp(v + 0.5));
      if (e.key === '-') zoomTo(scale - 0.5);
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [scale]);

  const touchDist = (t: React.TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  return (
    <div className="fixed inset-0 z-[4000] bg-black/90 flex items-center justify-center select-none print:hidden" onClick={onClose}>
      <div
        className="w-full h-full flex items-center justify-center overflow-hidden"
        style={{ touchAction: 'none' }}
        onWheel={(e) => { e.stopPropagation(); zoomTo(scale + (e.deltaY < 0 ? 0.3 : -0.3)); }}
        onPointerDown={(e) => { if (scale > 1) { drag.current = { x: e.clientX, y: e.clientY, px: pos.x, py: pos.y }; } }}
        onPointerMove={(e) => { if (drag.current && !pinch.current) setPos({ x: drag.current.px + (e.clientX - drag.current.x), y: drag.current.py + (e.clientY - drag.current.y) }); }}
        onPointerUp={() => { drag.current = null; }}
        onPointerLeave={() => { drag.current = null; }}
        onTouchStart={(e) => { if (e.touches.length === 2) pinch.current = { dist: touchDist(e.touches), scale }; }}
        onTouchMove={(e) => { if (e.touches.length === 2 && pinch.current) zoomTo(pinch.current.scale * touchDist(e.touches) / pinch.current.dist); }}
        onTouchEnd={(e) => { if (e.touches.length < 2) pinch.current = null; }}
      >
        <img
          src={src}
          alt={alt || ''}
          draggable={false}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => { e.stopPropagation(); zoomTo(scale > 1 ? 1 : 2.5); }}
          className="max-w-[95vw] max-h-[90vh] object-contain rounded-xl transition-transform duration-150"
          style={{ transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale})`, cursor: scale > 1 ? 'grab' : 'zoom-in' }}
        />
      </div>
      <div className="absolute top-4 right-4 flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={() => zoomTo(scale - 0.5)} aria-label="縮小" className="w-11 h-11 rounded-full bg-white/90 text-slate-800 text-2xl font-black shadow-lg active:scale-95">－</button>
        <button type="button" onClick={() => zoomTo(scale + 0.5)} aria-label="放大" className="w-11 h-11 rounded-full bg-white/90 text-slate-800 text-2xl font-black shadow-lg active:scale-95">＋</button>
        <button type="button" onClick={onClose} aria-label="關閉" className="w-11 h-11 rounded-full bg-white text-slate-800 flex items-center justify-center shadow-lg active:scale-95"><X size={22} /></button>
      </div>
      <div className="absolute bottom-6 left-0 right-0 text-center text-white/70 text-xs font-bold pointer-events-none">
        雙擊或按＋放大・放大後可以拖曳・點黑色地方關閉
      </div>
    </div>
  );
};

// 沒有放照片時顯示的底圖（不再隨機抓網路照片）
const RecipeImagePlaceholder: React.FC<{ variant?: 'thumb' | 'card' | 'large' }> = ({ variant = 'card' }) => (
  <div className="w-full h-full bg-gradient-to-br from-orange-50 to-amber-100 flex flex-col items-center justify-center gap-2">
    <img
      src={`${(import.meta as any).env?.BASE_URL || '/'}favicon.svg`}
      alt=""
      className={`opacity-50 ${variant === 'thumb' ? 'w-2/3 h-2/3' : variant === 'card' ? 'w-16 h-16' : 'w-24 h-24'}`}
    />
    {variant !== 'thumb' && <span className="text-xs font-bold text-orange-300">還沒有照片</span>}
  </div>
);

const RecipeCard: React.FC<{ recipe: Recipe; onClick: (r: Recipe) => void }> = ({ recipe, onClick }) => (
  <div onClick={() => onClick(recipe)} className="bg-white rounded-[32px] overflow-hidden border border-orange-50 shadow-sm hover:shadow-md transition-all cursor-pointer group">
    <div className="aspect-[16/10] relative overflow-hidden">
      {recipe.imageUrl ? <img src={recipe.imageUrl} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" alt={recipe.title} /> : <RecipeImagePlaceholder variant="card" />}
      {recipe.isTried && (
        <div className="absolute bottom-4 right-4 px-4 py-1.5 bg-orange-100/90 backdrop-blur-sm text-orange-600 text-xs font-black rounded-full border border-orange-200/50 shadow-sm">⏳ 待嘗試</div>
      )}
    </div>
    <div className="p-5">
      <div className="flex justify-between items-start gap-2 mb-3">
        <h3 className="text-lg font-black text-slate-800 break-words leading-tight">
          {renderHighlightedText(recipe.title, true)}
        </h3>
        <span className="text-xs font-black text-orange-500 bg-orange-50 px-3 py-1 rounded-xl border border-orange-100/50 shrink-0">{recipe.category}</span>
      </div>
      <p className="text-xs text-slate-400 font-bold mb-2">師傅：{recipe.master}</p>
      <div className="space-y-3">
        {recipe.totalDuration && (
          <div className="flex items-center gap-1 text-[11px] font-black text-[#E67E22] bg-orange-50/50 px-2 py-0.5 rounded-lg border border-orange-100/30 w-fit">
            <span>⏱️</span>
            <span>{formatTimeWithUnit(recipe.totalDuration)}</span>
          </div>
        )}
        <p className="text-[14px] text-slate-700 font-medium leading-relaxed mt-1">
          {renderHighlightedText(recipe.description || '點擊查看詳細配方...')}
          {!recipe.description && recipe.notes && renderHighlightedText(recipe.notes.slice(0, 80) + '...')}
        </p>
      </div>
    </div>
  </div>
);

// --- Helper: Firestore Error Handling ---
enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  }
  console.error('Firestore Error Details: ', JSON.stringify(errInfo));
  // We throw a user-friendly message locally but log the full detail for the AI/developer
  throw new Error(`Firestore ${operationType} failed at ${path}. Please check rules.`);
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    (this as any).state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: any) {
    return { hasError: true, errorMessage: error.message };
  }

  componentDidCatch(error: any, errorInfo: any) {
    console.error("ErrorBoundary caught an error", error, errorInfo);
  }

  render() {
    const s = (this as any).state;
    if (s.hasError) {
      return (
        <div className="min-h-screen bg-[#F5E6D3] flex items-center justify-center p-6">
          <div className="bg-white p-8 rounded-[40px] shadow-xl max-w-md text-center border-2 border-orange-100">
            <span className="text-4xl mb-4 block">⚠️</span>
            <h2 className="text-2xl font-black text-slate-800 mb-4">糟糕，出錯了</h2>
            <p className="text-slate-600 font-bold mb-6 leading-relaxed">
              系統遇到一些問題，請嘗試重新整理。
            </p>
            <div className="bg-red-50 p-4 rounded-2xl mb-6 overflow-hidden">
              <p className="text-xs text-red-500 font-mono break-all">{s.errorMessage}</p>
            </div>
            <button 
              onClick={() => window.location.reload()}
              className="w-full py-4 bg-[#E67E22] text-white rounded-full font-black shadow-lg hover:bg-orange-600 transition-all"
            >
              重新整理
            </button>
          </div>
        </div>
      );
    }
    return (this as any).props.children;
  }
}

// --- 3. 妳原本的主程式 App ---
const STORAGE_KEY = 'ai_recipe_box_data_v4';
const CATEGORIES_KEY = 'ai_recipe_box_categories_v4';
const KNOWLEDGE_KEY = 'ai_recipe_box_knowledge_v4';
const RESOURCE_STORAGE_KEY = 'ai_recipe_box_resources_v4';
const COMPLETED_STEPS_KEY = 'ai_recipe_box_completed_steps_v4';

const DEFAULT_SECTIONS_ORDER = [
  'liquidStarterIngredients', 'ingredients', 'fillingIngredients', 'decorationIngredients', 'customSectionIngredients'
];

const DEFAULT_CATEGORIES: Category[] = [
  { 
    id: 'cat-1', name: '麵包', order: 0,
    subcategories: [
      { id: 'sub-1-1', name: '吐司', order: 0 },
      { id: 'sub-1-2', name: '歐式', order: 1 },
      { id: 'sub-1-3', name: '日式', order: 2 },
      { id: 'sub-1-4', name: '甜麵包', order: 3 },
      { id: 'sub-1-5', name: '貝果', order: 4 },
      { id: 'sub-1-6', name: '法混', order: 5 },
      { id: 'sub-1-7', name: '中種/液種', order: 6 }
    ]
  },
  { 
    id: 'cat-2', name: '蛋糕', order: 1,
    subcategories: [
      { id: 'sub-2-1', name: '戚風', order: 0 },
      { id: 'sub-2-2', name: '海綿', order: 1 },
      { id: 'sub-2-3', name: '磅蛋糕', order: 2 },
      { id: 'sub-2-4', name: '生乳捲', order: 3 },
      { id: 'sub-2-5', name: '起司蛋糕', order: 4 },
      { id: 'sub-2-6', name: '慕斯', order: 5 }
    ]
  },
  { 
    id: 'cat-3', name: '點心', order: 2, 
    subcategories: [
      { id: 'sub-3-1', name: '餅乾', order: 0 },
      { id: 'sub-3-2', name: '塔派', order: 1 },
      { id: 'sub-3-3', name: '常溫蛋糕', order: 2 },
      { id: 'sub-3-4', name: '泡芙', order: 3 },
      { id: 'sub-3-5', name: '巧克力', order: 4 },
      { id: 'sub-3-6', name: '馬卡龍', order: 5 }
    ] 
  },
  { 
    id: 'cat-4', name: '餡料', order: 3, 
    subcategories: [
      { id: 'sub-4-1', name: '克林姆', order: 0 },
      { id: 'sub-4-2', name: '豆沙', order: 1 },
      { id: 'sub-4-3', name: '芋泥', order: 2 },
      { id: 'sub-4-4', name: '水果餡', order: 3 },
      { id: 'sub-4-5', name: '甘那許', order: 4 }
    ] 
  },
  { 
    id: 'cat-5', name: '抹醬/其他', order: 4, 
    subcategories: [
      { id: 'sub-5-1', name: '手工抹醬', order: 0 },
      { id: 'sub-5-2', name: '糖醬', order: 1 },
      { id: 'sub-5-3', name: '淋醬', order: 2 }
    ] 
  },
  { 
    id: 'cat-6', name: '中式點心', order: 5, 
    subcategories: [
      { id: 'sub-6-1', name: '月餅', order: 0 },
      { id: 'sub-6-2', name: '蛋黃酥', order: 1 },
      { id: 'sub-6-3', name: '饅頭', order: 2 },
      { id: 'sub-6-4', name: '包子', order: 3 },
      { id: 'sub-6-5', name: '酥餅', order: 4 }
    ] 
  },
  { 
    id: 'cat-7', name: '果醬', order: 6, 
    subcategories: [
      { id: 'sub-7-1', name: '單一果醬', order: 0 },
      { id: 'sub-7-2', name: '複合果醬', order: 1 }
    ] 
  }
];

const DEFAULT_KNOWLEDGE: Knowledge[] = [
  {
    id: 'kn-default',
    title: '鹽可頌整形技巧',
    content: '捲起時力道要輕，避免斷筋。尾端收口要壓在正下方，發酵後造型才不會散開。',
    master: '呂昇達老師',
    createdAt: Date.now()
  }
];

const MOLD_PRESETS = [
  { name: '自定義尺寸', type: 'none' },
  { name: '4吋圓模 (D10 H6)', type: 'circular', diameter: 10, height: 6 },
  { name: '6吋圓模 (D15 H7.5)', type: 'circular', diameter: 15, height: 7.5 },
  { name: '8吋圓模 (D20 H8)', type: 'circular', diameter: 20, height: 8 },
  { name: '12兩吐司模 (20x10x10)', type: 'rectangular', length: 20, width: 10, height: 10 },
  { name: '24兩吐司模 (32x10x10)', type: 'rectangular', length: 32, width: 10, height: 10 },
  { name: '半盤烤盤 (42x33x2)', type: 'rectangular', length: 42, width: 33, height: 2 }
];

const getTodayString = () => new Date().toISOString().split('T')[0];
const getThisMonthString = () => new Date().toISOString().substring(0, 7);
// 本週（週一開始）的日期字串，跟後端的算法一樣
const getThisWeekString = () => {
  const d = new Date();
  const diff = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().split('T')[0];
};
// AI 次數上限（後端也會檢查；管理員不受限制）
const AI_LIMITS = { freeMonthlyParse: 10, premiumMonthlyParse: 100, freeWeeklyQa: 3, premiumDailyQa: 30 };

// ---------------- AI 問答：挑出相關的食譜與筆記 ----------------
// 每次問答只把最相關的幾份完整內容送給 AI，其餘只送標題清單，
// 這樣不管存了幾百份食譜，每次問答的費用都差不多。
const AI_QA_MAX_FULL_RECIPES = 8;
const AI_QA_MAX_FULL_NOTES = 6;
const AI_QA_FULL_RECIPES_CHAR_BUDGET = 24000;
const AI_QA_FULL_NOTES_CHAR_BUDGET = 12000;
const AI_QA_INDEX_CHAR_BUDGET = 20000;

// 問題裡常見、但跟內容無關的字詞，不拿來比對
const AI_QA_STOP_PHRASES = [
  '為什麼', '是不是', '有沒有', '可不可以', '能不能', '請問', '怎麼', '如何', '什麼', '哪些', '哪個', '哪一',
  '可以', '一下', '幫我', '告訴', '推薦', '比較', '差別', '差異', '不同', '我的', '我有', '食譜', '筆記', '老師',
  '一個', '一些', '應該', '需要', '要用', '用什麼', '的話', '還是', '或是', '以及', '還有'
];

const toAiQaTerms = (text: string): string[] => {
  let t = String(text || '').toLowerCase();
  AI_QA_STOP_PHRASES.forEach(w => { t = t.split(w).join(' '); });
  const terms = new Set<string>();
  // 英文與數字：整個字 (例如 tangzhong、65)
  (t.match(/[a-z0-9]+/g) || []).forEach(w => { if (w.length >= 2) terms.add(w); });
  // 中文：兩個字一組 (例如「蝶豆花」→「蝶豆」「豆花」)
  (t.match(/[一-鿿]+/g) || []).forEach(seg => {
    if (seg.length === 1) return;
    for (let i = 0; i < seg.length - 1; i++) {
      const pair = seg.slice(i, i + 2);
      // 含有「的、是、嗎…」這類虛詞的組合沒有意義，略過
      if (!/[的了嗎呢吧是要在和與跟就也都很]/.test(pair)) terms.add(pair);
    }
  });
  return Array.from(terms);
};

const allRecipeIngredients = (r: Recipe): Ingredient[] => [
  ...(r.ingredients || []),
  ...(r.liquidStarterIngredients || []),
  ...(r.fillingIngredients || []),
  ...(r.decorationIngredients || []),
  ...(r.customSectionIngredients || []),
];

const scoreByTerms = (terms: string[], weightedFields: [string, number][]): number => {
  let score = 0;
  for (const term of terms) {
    for (const [field, weight] of weightedFields) {
      if (field && field.includes(term)) score += weight;
    }
  }
  return score;
};

const formatRecipeForAi = (r: Recipe): string => {
  const sections: [string, Ingredient[] | undefined][] = [
    [r.mainSectionName || '主麵團', r.ingredients],
    [r.liquidStarterName || '液種/中種', r.liquidStarterIngredients],
    [r.fillingSectionName || '內餡', r.fillingIngredients],
    [r.decorationSectionName || '裝飾', r.decorationIngredients],
    [r.customSectionName || '其他', r.customSectionIngredients],
  ];
  const ingredientLines = sections
    .filter(([, list]) => list && list.length > 0)
    .map(([name, list]) => `${name}: ${(list || []).map(i => `${i.name} ${i.amount}${i.unit}`).join(', ')}`)
    .join('\n');
  const ferment = (r.fermentationStages || [])
    .map(s => `${s.name} ${s.time}${s.timeUnit || ''}${s.temperature ? ` ${s.temperature}°C` : ''}${s.humidity ? ` 濕度${s.humidity}` : ''}`)
    .join('；');
  const bake = (r.bakingStages || [])
    .map(s => `${s.name} 上火${s.topHeat}/下火${s.bottomHeat} ${s.time}${s.timeUnit || ''}`)
    .join('；');
  return `ID: ${r.id}
類型: 食譜
標題: ${r.title}
老師/作者: ${r.master || '未註記'}
分類: ${r.category || ''}${r.subcategory ? ` > ${r.subcategory}` : ''}
介紹: ${r.description || '無'}
材料:
${ingredientLines || '無'}
${ferment ? `發酵: ${ferment}\n` : ''}${bake ? `烘烤: ${bake}\n` : ''}步驟:
${(r.instructions || []).join('\n')}
${r.moldName ? `模具: ${r.moldName}\n` : ''}${r.equipment && r.equipment.length ? `器具: ${r.equipment.join(', ')}\n` : ''}備註: ${r.notes || '無'}
標籤: ${r.tags && r.tags.length ? r.tags.join(', ') : '無'}`;
};

const buildAiQaContext = (question: string, recipes: Recipe[], notes: Knowledge[]) => {
  const terms = toAiQaTerms(question);

  const rankedRecipes = recipes
    .map(r => ({
      item: r,
      score: scoreByTerms(terms, [
        [String(r.title || '').toLowerCase(), 6],
        [[(r.tags || []).join(' '), r.category, r.subcategory, r.master].join(' ').toLowerCase(), 3],
        [allRecipeIngredients(r).map(i => i.name).join(' ').toLowerCase(), 2],
        [[r.description, r.notes, (r.instructions || []).join(' ')].join(' ').toLowerCase(), 1],
      ])
    }))
    .sort((a, b) => b.score - a.score || (b.item.updatedAt || b.item.createdAt || 0) - (a.item.updatedAt || a.item.createdAt || 0));

  const rankedNotes = notes
    .map(k => ({
      item: k,
      score: scoreByTerms(terms, [
        [String(k.title || '').toLowerCase(), 6],
        [String(k.master || '').toLowerCase(), 3],
        [String(k.content || '').toLowerCase(), 1],
      ])
    }))
    .sort((a, b) => b.score - a.score || (b.item.createdAt || 0) - (a.item.createdAt || 0));

  // 有相關的就挑相關的；完全沒有相關（例如「推薦一個簡單的」）就挑最近的幾份
  const anyRecipeMatch = rankedRecipes.some(x => x.score > 0);
  const anyNoteMatch = rankedNotes.some(x => x.score > 0);
  const nothingMatched = !anyRecipeMatch && !anyNoteMatch;
  const recipeCandidates = anyRecipeMatch ? rankedRecipes.filter(x => x.score > 0) : (nothingMatched ? rankedRecipes.slice(0, 3) : []);
  const noteCandidates = anyNoteMatch ? rankedNotes.filter(x => x.score > 0) : (nothingMatched ? rankedNotes.slice(0, 2) : []);

  const fullRecipeTexts: string[] = [];
  const fullRecipeIds = new Set<string>();
  let used = 0;
  for (const { item } of recipeCandidates) {
    if (fullRecipeTexts.length >= AI_QA_MAX_FULL_RECIPES) break;
    const text = formatRecipeForAi(item);
    if (used + text.length > AI_QA_FULL_RECIPES_CHAR_BUDGET && fullRecipeTexts.length > 0) break;
    fullRecipeTexts.push(`[食譜 #${fullRecipeTexts.length + 1}]\n${text}`);
    fullRecipeIds.add(item.id);
    used += text.length;
  }

  const fullNoteTexts: string[] = [];
  const fullNoteIds = new Set<string>();
  used = 0;
  for (const { item } of noteCandidates) {
    if (fullNoteTexts.length >= AI_QA_MAX_FULL_NOTES) break;
    const text = `ID: ${item.id}\n類型: 筆記\n標題: ${item.title}\n老師/作者: ${item.master || '未註記'}\n內容: ${item.content}`;
    if (used + text.length > AI_QA_FULL_NOTES_CHAR_BUDGET && fullNoteTexts.length > 0) break;
    fullNoteTexts.push(`[筆記 #${fullNoteTexts.length + 1}]\n${text}`);
    fullNoteIds.add(item.id);
    used += text.length;
  }

  // 其他食譜與筆記只送標題，讓 AI 知道還有哪些可以推薦
  const indexLines: string[] = [];
  let indexUsed = 0;
  for (const { item } of rankedRecipes) {
    if (fullRecipeIds.has(item.id)) continue;
    const line = `- [食譜] ID: ${item.id}｜${item.title}｜${item.category || ''}${item.subcategory ? `>${item.subcategory}` : ''}｜${item.master || ''}`;
    if (indexUsed + line.length > AI_QA_INDEX_CHAR_BUDGET) break;
    indexLines.push(line);
    indexUsed += line.length;
  }
  for (const { item } of rankedNotes) {
    if (fullNoteIds.has(item.id)) continue;
    const line = `- [筆記] ID: ${item.id}｜${item.title}｜${item.master || ''}`;
    if (indexUsed + line.length > AI_QA_INDEX_CHAR_BUDGET) break;
    indexLines.push(line);
    indexUsed += line.length;
  }

  const indexBlock = indexLines.length > 0
    ? `\n\n【其他食譜與筆記（只有標題，沒有內容；可以推薦使用者打開查看，但不可以猜測其中的材料或做法）】\n${indexLines.join('\n')}`
    : '';

  return {
    recipesContext: fullRecipeTexts.join('\n\n') + indexBlock,
    notesContext: fullNoteTexts.join('\n\n'),
  };
};

const formatTimeWithUnit = (time: string, unit?: string) => {
  if (!time) return '--';
  const str = time.toString().trim();
  
  // 如果已經包含中文字（分鐘或小時），且沒有傳入 unit，則直接返回原字串（避免重複處理）
  if (!unit && (str.includes('分鐘') || str.includes('小時'))) {
    return str;
  }

  // 清理所有可能的單位
  const cleanTime = str.replace(/\s*(min|mins|m|h|hr|hrs|分鐘|小時)\b/gi, '').trim();
  
  // 偵測是否為數字或區間 (例如 40~50, 1.5-2)
  const isNumericish = /^[\d\s\.~-]+$/.test(cleanTime);
  
  // 如果清理後既不是數字也不是區間（例如：需隔夜），則直接返回原文字
  if (!isNumericish || cleanTime === '') {
    return str;
  }

  // 決定單位
  let detectedUnit = unit;
  if (!detectedUnit) {
    // 偵測舊資料中的單位
    const lowerStr = str.toLowerCase();
    if (lowerStr.includes('h') || lowerStr.includes('小時')) {
      detectedUnit = '小時';
    } else {
      // 預設或偵測到分鐘相關
      detectedUnit = '分鐘';
    }
  }
  
  // 加上空格並回傳，確保單位顯示
  return `${cleanTime} ${detectedUnit}`;
};

const DisplayIngredientSection: React.FC<{ 
  ingredients: Ingredient[], 
  title: string, 
  isBaking: boolean, 
  showPercentage: boolean,
  scalingFactor?: number,
  onReverseScale?: (index: number, newAmount: number) => void,
  baseIngredientIndex?: number | null
}> = ({ ingredients, title, isBaking, showPercentage, scalingFactor = 1, onReverseScale, baseIngredientIndex }) => {
  if (!ingredients || ingredients.length === 0) return null;

  const localBaseInfo = useMemo(() => {
    let flourTotal = 0;
    let sectionTotal = 0;
    ingredients.forEach(ing => {
      const amt = typeof ing.amount === 'number' ? ing.amount : parseFloat(ing.amount as string) || 0;
      const isWeight = isWeightUnit(ing.unit || 'g');
      if (isWeight) sectionTotal += amt;
      if (ing.isFlour && isWeight) flourTotal += amt;
    });
    
    if (flourTotal > 0) return { weight: flourTotal, name: '總粉量', sectionTotal };
    if (ingredients.length > 0) {
      const firstWeightIng = ingredients.find(ing => isWeightUnit(ing.unit || 'g'));
      const baseIng = firstWeightIng || ingredients[0];
      const baseAmt = typeof baseIng.amount === 'number' ? baseIng.amount : parseFloat(baseIng.amount as string) || 0;
      return { weight: baseAmt || 1, name: baseIng.name || '基準材料', sectionTotal };
    }
    return { weight: 1, name: '基準材料', sectionTotal };
  }, [ingredients]);

  return (
    <div className="mb-10 bg-white rounded-[40px] border-2 border-orange-50 p-8 shadow-sm overflow-hidden print:rounded-2xl print:border-slate-200 print:p-2 print:mb-0 print:w-[calc(50%-0.5rem)] max-w-3xl mx-auto">
      <div className="mb-8 flex flex-col gap-3 print:mb-2">
        <div className="flex items-center">
          <span className="px-6 py-2 bg-[#E67E22] text-white text-base font-black rounded-2xl shadow-sm uppercase tracking-widest print:px-3 print:py-1 print:text-sm">
            {title}
          </span>
        </div>
        {isBaking && showPercentage && (
          <div className="ml-1 flex items-center gap-2 print:hidden">
            <span className="text-xs font-black text-slate-500 uppercase tracking-widest">基準:</span>
            <span className="text-sm font-bold text-slate-600 lowercase italic">
              (以 {localBaseInfo.name} 為 100%)
            </span>
          </div>
        )}
      </div>
      <div className="space-y-0 print:grid-1">
        {/* 表頭 (PDF中隱藏以省空間) */}
        <div className="flex items-center px-2 md:px-6 py-4 border-b border-orange-100/50 text-[18px] font-black text-slate-500 uppercase tracking-widest bg-orange-50/30 rounded-t-2xl print:hidden gap-0 mb-2 md:mb-0 overflow-hidden flex-nowrap">
          <div className="flex-[4] px-1 truncate shrink-0">材料名稱</div>
          <div className="flex-[6] flex items-center justify-between shrink-0 gap-0 pr-0">
            <div className="flex-[3] text-center px-1 whitespace-nowrap min-w-[70px]">重量 (G)</div>
            {isBaking && showPercentage && <div className="flex-[2] text-center px-1 whitespace-nowrap min-w-[100px]">百分比 (%)</div>}
          </div>
        </div>

        {ingredients.map((ing, idx) => {
          const rawAmt = ing.amount;
          const numericAmt = typeof rawAmt === 'number' ? rawAmt : parseFloat(rawAmt) || 0;
          const scaledAmt = numericAmt * scalingFactor;
          const isAdjustableAmt = ing.unit === '適量' || ing.unit === '少許';
          const isWeight = isWeightUnit(ing.unit || 'g');
          const percentage = (localBaseInfo.weight > 0 && isWeight) ? (numericAmt / localBaseInfo.weight * 100).toFixed(1).replace(/\.0$/, '') : '';
          const isBase = baseIngredientIndex === idx;

          return (
            <div key={`scaling-ing-${idx}`} className={`flex flex-col md:flex-row md:items-center py-4 border-b border-orange-50/50 last:border-0 px-2 md:px-6 hover:bg-orange-50/20 transition-colors rounded-2xl gap-3 md:gap-0 mb-3 md:mb-0 print:mb-0 print:py-0.5 print:border-slate-100 print:rounded-none print:hover:bg-transparent print:flex-row print:items-center ${isBase ? 'bg-orange-50/50 border-orange-200 print:bg-transparent print:border-slate-100' : ''}`}>
              {/* 第一行：材料名稱 */}
              <div className="flex items-start gap-4 w-full md:flex-[4] px-1 pt-1 print:gap-1 print:flex-1 print:pt-0">
                <span className={`shrink-0 w-3 h-3 rounded-full mt-2 print:w-1.5 print:h-1.5 print:mt-1 ${ing.isFlour ? 'bg-orange-500 shadow-[0_0_8px_rgba(230,126,34,0.4)] print:bg-slate-400' : 'bg-slate-200'}`} />
                <span className="text-slate-800 font-black text-lg leading-snug whitespace-pre-wrap break-words print:text-[12px] print:font-bold">
                  {ing.name}
                  {isBase && <span className="inline-flex items-center ml-2 text-orange-500 text-sm print:hidden" title="基準材料">⚖️</span>}
                </span>
              </div>

              {/* 第二行：數據列 (重量與百分比) 併排顯示 */}
              <div className="flex shrink-0 items-center justify-between md:flex-[6] w-full md:w-auto pl-7 md:pl-0 px-2 md:px-0 print-data-group gap-0 print:flex-none print:w-28 print:justify-end print:gap-1">
                {/* 重量欄位：精確對齊表頭 */}
                <div className="flex-[3] flex justify-start md:justify-center items-center print-weight-cell print:flex-none print:w-14 print:justify-end">
                  <div className="flex items-center justify-center w-full print:justify-end">
                    {onReverseScale && isWeight && (
                      <div className="relative flex items-center print:hidden">
                        <input 
                          type="number" 
                          step="0.1"
                          value={scaledAmt.toFixed(1).replace(/\.0$/, '')} 
                          onChange={(e) => onReverseScale(idx, parseFloat(e.target.value) || 0)}
                          className={`w-28 px-2 py-1.5 bg-white border-2 rounded-lg text-center font-black text-xl md:text-lg outline-none transition-all tabular-nums ${isBase ? 'border-orange-400 text-orange-600' : 'border-orange-100 focus:border-orange-300 text-slate-900 shadow-sm'}`}
                        />
                        <span className="ml-2 text-sm font-bold text-slate-400 w-5 text-left">{ing.unit}</span>
                      </div>
                    )}
                    
                    <div className={`flex items-baseline justify-center min-w-[70px] md:min-w-0 print:min-w-0 ${(onReverseScale && isWeight) ? 'hidden print:flex' : 'flex'}`}>
                      <span className={`text-2xl md:text-lg font-black tabular-nums print:text-[11px] print:font-normal ${isBase ? 'text-orange-600' : 'text-slate-700'}`}>
                        {isAdjustableAmt ? (ing.unit) : (numericAmt * scalingFactor).toFixed(1).replace(/\.0$/, '')}
                      </span>
                      {!isAdjustableAmt && (
                        <span className="text-sm font-bold text-slate-400 ml-2 w-5 text-left print:text-[10px] print:font-normal print:ml-1">{ing.unit}</span>
                      )}
                    </div>
                  </div>
                </div>

                {/* 百分比欄位：精確對齊表頭 */}
                {isBaking && showPercentage && (
                  <div className="flex-[2] flex justify-end md:justify-center items-center print-percent-cell min-w-[100px] print:min-w-0 print:flex-none print:w-12 print:justify-end">
                    {percentage ? (
                      <span className="text-sm md:text-base font-black px-4 py-2 rounded-xl bg-orange-50 text-orange-600 shadow-sm min-w-[85px] text-center border border-orange-100/50 tabular-nums print:bg-transparent print:border-none print:px-0 print:py-0 print:text-[11px] print:text-slate-400 print:font-normal">
                        ({percentage}%)
                      </span>
                    ) : (
                      <div className="min-w-[85px] print:hidden" />
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-2 pt-2 border-t border-orange-100/50 flex justify-between items-center px-2 sm:px-6 print:px-0">
        <span className="text-xs font-black text-slate-400 uppercase tracking-widest print:text-[10px]">區塊總重:</span>
        <span className="text-xl font-black tabular-nums text-slate-700 print:text-sm">
          {(ingredients.reduce((acc, ing) => {
            if (!isWeightUnit(ing.unit || 'g')) return acc;
            const amt = typeof ing.amount === 'number' ? ing.amount : parseFloat(ing.amount as string) || 0;
            return acc + amt;
          }, 0) * scalingFactor).toFixed(1).replace(/\.0$/, '')}
          <span className="text-sm font-bold text-slate-400 ml-1 print:text-[10px]">g</span>
        </span>
      </div>
    </div>
  );
};

const isWeightUnit = (unit: string) => {
  if (!unit) return false;
  const u = unit.trim().toLowerCase();
  return ['g', '公克', '克', 'kg', '公斤', '千克', 'ml', '毫升', 'l', '公升', '升', 'cc', 'c.c.'].includes(u);
};

// Core UI: Stable Ingredient List
const IngredientList: React.FC<{ 
  items: Ingredient[], 
  title: string, 
  fieldKey: keyof Recipe, 
  customTitleKey?: keyof Recipe,
  onMoveSection: (direction: 'up' | 'down') => void,
  sectionIndex: number, 
  totalSections: number,
  formRecipe: Partial<Recipe>,
  setFormRecipe: React.Dispatch<React.SetStateAction<Partial<Recipe>>>,
  handleUpdateIngredient: (fieldKey: keyof Recipe, index: number, field: keyof Ingredient, val: any) => void,
  moveIngredient: (fieldKey: keyof Recipe, index: number, direction: 'up' | 'down') => void,
  triggerConfirm: (onConfirm: () => void) => void,
  lastUsedUnit: string,
  setLastUsedUnit: (unit: string) => void
}> = ({ 
  items, title, fieldKey, customTitleKey, onMoveSection, sectionIndex, totalSections, 
  formRecipe, setFormRecipe, handleUpdateIngredient, moveIngredient, triggerConfirm,
  lastUsedUnit, setLastUsedUnit
}) => {
  const localBaseInfo = useMemo(() => {
    let flourTotal = 0;
    let sectionTotal = 0;
    items.forEach(ing => {
      const amt = typeof ing.amount === 'number' ? ing.amount : parseFloat(ing.amount as string) || 0;
      if (isWeightUnit(ing.unit || 'g')) {
        sectionTotal += amt;
        if (ing.isFlour) flourTotal += amt;
      }
    });
    if (flourTotal > 0) return { weight: flourTotal, name: '總粉量', sectionTotal };
    if (items.length > 0) {
      return { weight: parseFloat(String(items[0].amount)) || 0, name: items[0].name || '基準材料', sectionTotal };
    }
    return { weight: 0, name: '基準材料', sectionTotal };
  }, [items]);

  const localBase = localBaseInfo.weight;

  return (
    <div className="mb-8 p-4 sm:p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm relative group/section overflow-hidden">
      {/* 修正後的 IngredientList 標題區塊：防止按鈕被擠出 */}
      <div className="flex justify-between items-center mb-2 gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div className="flex flex-col shrink-0">
            <button type="button" onClick={() => onMoveSection('up')} disabled={sectionIndex === 0} className="p-1 text-slate-300 disabled:opacity-0"><svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 15l7-7 7 7" /></svg></button>
            <button type="button" onClick={() => onMoveSection('down')} disabled={sectionIndex === totalSections - 1} className="p-1 text-slate-300 disabled:opacity-0"><svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M19 9l-7 7-7-7" /></svg></button>
          </div>
          {customTitleKey ? (
            <input 
              type="text" 
              value={String(formRecipe[customTitleKey] || '')} 
              onChange={(e) => setFormRecipe(prev => ({ ...prev, [customTitleKey]: e.target.value }))} 
              placeholder={title} 
              className="text-sm font-black text-white placeholder:text-white/60 uppercase tracking-widest bg-[#E67E22] px-4 py-2 rounded-2xl border-none outline-none w-full min-w-0 shadow-sm focus:ring-2 focus:ring-orange-200 transition-all" 
            />
          ) : (
            <div className="px-4 py-2 bg-[#E67E22] rounded-2xl shadow-sm">
              <label className="text-sm font-black text-white uppercase tracking-widest whitespace-nowrap">{title}</label>
            </div>
          )}
        </div>
        <button 
          type="button" 
          onClick={() => setFormRecipe(prev => ({ ...prev, [fieldKey]: [...(prev[fieldKey] as Ingredient[] || []), { name: '', amount: '', unit: 'g', isFlour: false }] }))} 
          className="shrink-0 text-[10px] font-bold bg-[#E67E22] text-white px-3 py-1.5 rounded-lg shadow-sm active:scale-95 transition-all whitespace-nowrap"
        >
          + 新增材料
        </button>
      </div>

      {/* 基準提示文字 */}
      {formRecipe.isBakingRecipe && (
        <div className="ml-10 mb-5 flex items-center gap-2">
          <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">基準:</span>
          <span className="text-xs font-bold text-slate-500 lowercase italic">
            (以 {localBaseInfo.name} 為 100%)
          </span>
        </div>
      )}
      <div className="space-y-4 sm:space-y-2">
        {items.map((ing, idx) => {
          const numericAmt = typeof ing.amount === 'number' ? ing.amount : parseFloat(ing.amount as string) || 0;
          const isWeight = isWeightUnit(ing.unit || 'g');
          const isAdjustable = ing.unit === '適量' || ing.unit === '少許';
          const percentage = (localBase > 0 && isWeight) ? (numericAmt / localBase * 100).toFixed(1).replace(/\.0$/, '') : '';

          return (
            <div key={`${fieldKey}-${idx}`} className="flex flex-col sm:flex-row gap-3 sm:gap-4 sm:items-center bg-slate-50/30 sm:bg-transparent p-4 sm:p-0 rounded-2xl sm:rounded-none border border-slate-100 sm:border-none">
              {/* 第一排：粉/水切換 + 材料名稱 */}
              <div className="flex gap-2 items-center w-full sm:flex-[55] sm:basis-0 min-w-0">
                {formRecipe.isBakingRecipe && (
                  <button 
                    type="button" 
                    onClick={() => handleUpdateIngredient(fieldKey, idx, 'isFlour', !ing.isFlour)} 
                    disabled={!isWeight}
                    className={`shrink-0 w-12 h-12 sm:w-8 sm:h-10 rounded-xl text-xs font-black transition-all ${!isWeight ? 'bg-slate-50 text-slate-200' : ing.isFlour ? 'bg-orange-500 text-white shadow-sm' : 'bg-slate-100 text-slate-400'}`}
                  >
                    粉
                  </button>
                )}
                <textarea 
                  value={ing.name ?? ''} 
                  rows={1}
                  onChange={(e) => {
                    handleUpdateIngredient(fieldKey, idx, 'name', e.target.value);
                    // Auto-resize
                    e.target.style.height = 'auto';
                    e.target.style.height = e.target.scrollHeight + 'px';
                  }} 
                  onFocus={(e) => {
                    e.target.style.height = 'auto';
                    e.target.style.height = e.target.scrollHeight + 'px';
                  }}
                  className="flex-1 w-0 min-h-[48px] sm:min-h-[40px] py-3 sm:py-2.5 px-4 sm:px-3 rounded-xl border border-slate-100 bg-white sm:bg-slate-50/50 text-base sm:text-xs outline-none focus:ring-1 focus:ring-orange-200 transition-all whitespace-pre-wrap resize-none overflow-hidden" 
                  placeholder="材料名稱 (可換行)" 
                />
              </div>

              {/* 第二排：百分比 + 重量 + 單位 + 移除 (手機版併排) */}
              <div className="flex gap-2 items-center w-full sm:flex-[45] sm:basis-0 min-w-0">
                {formRecipe.isBakingRecipe && (
                  <div className={`flex-[3] sm:flex-1 relative min-w-0 sm:min-w-[70px] ${isAdjustable ? 'opacity-0 pointer-events-none' : ''}`}>
                    <input 
                      type="text" 
                      value={percentage} 
                      disabled={!isWeight || isAdjustable}
                      onChange={(e) => {
                        if (!isWeight || isAdjustable) return;
                        const pct = parseFloat(e.target.value) || 0;
                        const newAmt = (pct * localBase / 100).toFixed(1).replace(/\.0$/, '');
                        handleUpdateIngredient(fieldKey, idx, 'amount', newAmt);
                      }}
                      className={`w-full h-12 sm:h-10 px-4 sm:px-1 rounded-xl border outline-none transition-all text-center text-base sm:text-xs font-bold ${!isWeight ? 'bg-slate-100 border-slate-100 text-slate-300' : 'border-slate-100 bg-white sm:bg-slate-50/50 text-orange-600 focus:ring-1 focus:ring-orange-200'}`} 
                      placeholder="%" 
                    />
                    {isWeight && !isAdjustable && <span className="absolute right-1 top-1/2 -translate-y-1/2 text-[9px] text-orange-300 font-bold pointer-events-none">%</span>}
                  </div>
                )}
                <div className={`flex-[4] sm:flex-1 relative min-w-0 sm:min-w-[70px] ${isAdjustable ? 'opacity-0 pointer-events-none' : ''}`}>
                  <input 
                    type="text" 
                    value={isAdjustable ? '' : (ing.amount ?? '')} 
                    disabled={isAdjustable}
                    onChange={(e) => handleUpdateIngredient(fieldKey, idx, 'amount', e.target.value)} 
                    className="w-full h-12 sm:h-10 px-4 sm:px-1 rounded-xl border border-slate-100 bg-white sm:bg-slate-50/50 text-base sm:text-xs text-center outline-none focus:ring-1 focus:ring-orange-200 transition-all font-bold" 
                    placeholder={isWeight ? "克數" : "數量"} 
                  />
                </div>
                <div className="flex-[3] sm:flex-1 relative min-w-0 sm:min-w-[70px] shrink-0">
                  <select 
                    value={ing.unit ?? 'g'} 
                    onChange={(e) => {
                      const newUnit = e.target.value;
                      setLastUsedUnit(newUnit);
                      handleUpdateIngredient(fieldKey, idx, 'unit', newUnit);
                      // If changing to non-weight unit or adjustable, set relevant logic
                      if ((!isWeightUnit(newUnit) || newUnit === '適量' || newUnit === '少許') && ing.isFlour) {
                        handleUpdateIngredient(fieldKey, idx, 'isFlour', false);
                      }
                      if (newUnit === '適量' || newUnit === '少許') {
                         handleUpdateIngredient(fieldKey, idx, 'amount', '');
                      }
                    }} 
                    className="w-full h-12 sm:h-10 px-1 rounded-xl border border-slate-100 bg-orange-50/50 text-base sm:text-xs outline-none focus:ring-1 focus:ring-orange-200 transition-all text-center appearance-none cursor-pointer font-black text-[#8B5E3C]"
                  >
                    <option value="g">g</option>
                    <option value="kg">kg</option>
                    <option value="ml">ml</option>
                    <option value="L">L</option>
                    <option value="顆">顆</option>
                    <option value="個">個</option>
                    <option value="條">條</option>
                    <option value="小匙">小匙</option>
                    <option value="大匙">大匙</option>
                    <option value="適量">適量</option>
                    <option value="少許">少許</option>
                    <option value="份">份</option>
                  </select>
                </div>
                <button 
                  type="button" 
                  onClick={() => triggerConfirm(() => setFormRecipe(prev => ({ ...prev, [fieldKey]: (prev[fieldKey] as Ingredient[]).filter((_, i) => i !== idx) })))} 
                  className="flex-[1] sm:flex-none sm:w-10 h-12 sm:h-10 flex items-center justify-center text-red-400 hover:text-red-600 transition-all"
                >
                  🗑️
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {items.length > 0 && (
        <div className="mt-4 pt-4 border-t border-orange-50/50 flex justify-between items-center px-2">
          <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">區塊總重 (僅計重量單位):</span>
          <span className="text-sm font-black text-slate-600 tabular-nums">
            {localBaseInfo.sectionTotal.toFixed(1).replace(/\.0$/, '')}
            <span className="text-[10px] ml-0.5 text-slate-400">g</span>
          </span>
        </div>
      )}
    </div>
  );
};

// --- 2. 輔助元件 (UI Components) ---

const SubscriptionModal: React.FC<{ 
  isOpen: boolean; 
  onClose: () => void; 
  message?: string;
  onCheckout: (planType: 'monthly' | 'yearly' | 'permanent') => void;
  isCheckoutLoading: boolean;
}> = ({ isOpen, onClose, message, onCheckout, isCheckoutLoading }) => {
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-[5000] flex items-center justify-center p-4 sm:p-6 bg-slate-900/40 backdrop-blur-[8px] animate-in fade-in duration-300">
      <motion.div 
        initial={{ scale: 0.9, opacity: 0, y: 20 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        style={{ width: 'max(400px, 50%)', maxHeight: '85vh' }}
        className="bg-[#FDF8F3] rounded-[32px] shadow-[0_40px_100px_rgba(139,94,61,0.3)] border border-[#E8DCCB] flex flex-col relative overflow-y-auto modern-scrollbar"
      >
        {/* 背景裝飾 */}
        <div className="absolute top-0 left-0 w-full h-24 bg-gradient-to-b from-orange-100/50 to-transparent pointer-events-none" />
        
        {/* 關閉按鈕 */}
        <button 
          onClick={onClose}
          className="absolute top-6 right-6 z-50 p-2 rounded-full bg-white/80 text-[#8B5E3C] hover:bg-white hover:rotate-90 transition-all active:scale-90 shadow-md border border-orange-100"
        >
          <X size={20} />
        </button>

        <div className="p-6 sm:p-8 flex flex-col items-center">
          {/* Logo / Header */}
          <div className="pt-2 mb-6 flex flex-col items-center">
            <h2 className="text-[#8B5A2B] font-black text-2xl tracking-tighter">烘焙靈感箱</h2>
            <div className="flex items-center gap-2 mt-1">
              <span className="text-[10px] font-black text-orange-500 uppercase tracking-widest bg-orange-50 px-2.5 py-0.5 rounded-full border border-orange-100">Premium Plans</span>
            </div>
          </div>

          {message && (
            <div className="w-full max-w-[450px] mb-6 p-4 bg-orange-50/80 rounded-2xl border border-orange-100 text-center">
              <p className="text-[#8B5E3C] text-xs font-black leading-relaxed">{message}</p>
            </div>
          )}

          {/* 方案對照 */}
          <div className="w-full px-2 mb-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5 w-full max-w-[650px] mx-auto py-2">
              {/* Free Plan */}
              <div className="bg-white/60 rounded-3xl p-6 border border-slate-100 flex flex-col h-full min-h-[180px]">
                <div className="mb-4">
                  <h3 className="text-slate-500 font-black text-xl mb-1 leading-tight">Standard <br /> <span className="whitespace-nowrap">免費版</span></h3>
                  <div className="flex items-baseline gap-1">
                    <span className="text-slate-800 font-black text-3xl">$0</span>
                    <span className="text-slate-400 text-sm font-bold">/ 月</span>
                  </div>
                </div>
                <ul className="space-y-3 mb-6 flex-1">
                  <li className="flex items-center gap-2.5 text-sm font-bold text-slate-500">
                    <span className="text-orange-400">✓</span> 限制 10 份食譜
                  </li>
                  <li className="flex items-center gap-2.5 text-sm font-bold text-slate-500">
                    <span className="text-orange-400">✓</span> 每月 10 次 AI 解析
                  </li>
                </ul>
              </div>

              {/* Premium Plan */}
              <div className="bg-orange-500 rounded-3xl p-6 shadow-xl shadow-orange-200 border-2 border-orange-400 flex flex-col transform hover:scale-[1.01] transition-transform h-full min-h-[180px]">
                <div className="mb-4">
                  <div className="flex justify-between items-start">
                    <h3 className="text-white font-black text-xl mb-1 leading-tight">Premium</h3>
                    <span className="bg-white/20 text-white text-[10px] px-1.5 py-0.5 rounded-lg font-black italic">PRO</span>
                  </div>
                  <div className="flex items-baseline gap-1">
                    <span className="text-white font-black text-3.5xl">升級解鎖</span>
                  </div>
                </div>
                <ul className="space-y-3 mb-6 flex-1">
                  <li className="flex items-center gap-2.5 text-sm font-black text-white">
                    <span>✨</span> 無限食譜儲存 (∞)
                  </li>
                  <li className="flex items-center gap-2.5 text-sm font-black text-white">
                    <span>✨</span> 每月 100 次 AI 解析、每天 30 次問答
                  </li>
                  <li className="flex items-center gap-2.5 text-sm font-black text-white">
                    <span>✨</span> 專業雙欄 PDF 導出
                  </li>
                  <li className="flex items-center gap-2.5 text-sm font-black text-white">
                    <span>✨</span> 規格自動識別功能
                  </li>
                  <li className="flex items-center gap-2.5 text-sm font-black text-white">
                    <span>✨</span> QR Code 數位導航
                  </li>
                </ul>
              </div>
            </div>
          </div>

          {/* 方案選擇與按鈕區域 */}
          <div className="w-full max-w-[450px] flex flex-col items-center space-y-3 pb-4">
            <div className="text-center mb-1">
              <span className="text-xs font-black text-[#8B5A2B]/75 tracking-wider">選擇付費方案 (由安全藍新金流處理)</span>
            </div>
            
            <button 
              onClick={() => onCheckout('monthly')}
              disabled={isCheckoutLoading}
              className="w-full py-3 bg-[#E67E22] text-white rounded-[18px] font-black text-sm shadow-[0_4px_12px_rgba(230,126,34,0.15)] hover:bg-[#D35400] transition-all active:scale-[0.98] disabled:opacity-50 flex items-center justify-between px-6"
            >
              <div className="flex items-center gap-2">
                <span>📅</span>
                <span>Premium 月費訂閱</span>
              </div>
              <span className="font-extrabold text-base">NT$ 120 / 月</span>
            </button>
            
            <button 
              onClick={() => onCheckout('yearly')}
              disabled={isCheckoutLoading}
              className="w-full py-3 bg-gradient-to-r from-orange-500 to-orange-600 text-white rounded-[18px] font-black text-sm shadow-[0_6px_16px_rgba(243,156,18,0.25)] hover:shadow-lg transition-all active:scale-[0.98] disabled:opacity-50 flex items-center justify-between px-6 border border-orange-400 relative overflow-hidden"
            >
              <div className="absolute top-0 right-0 bg-yellow-400 text-orange-950 text-[8px] font-black px-2 py-0.5 rounded-bl-lg uppercase tracking-wider">最划算</div>
              <div className="flex items-center gap-2">
                <span>🔥</span>
                <span>Premium 年費訂閱</span>
              </div>
              <span className="font-extrabold text-base">NT$ 1,190 / 年</span>
            </button>

            {isCheckoutLoading && (
              <div className="text-xs text-orange-600 font-bold flex items-center gap-2 animate-pulse pt-2">
                <span className="animate-spin w-3.5 h-3.5 border-2 border-orange-500 border-t-transparent rounded-full"></span>
                安全連線至藍新金流收銀台...
              </div>
            )}
            
            <button 
              onClick={onClose}
              className="w-full pt-2 text-slate-400 font-bold text-[11px] hover:text-slate-600 transition-all text-center"
            >
              暫時不需要，繼續使用免費版
            </button>
          </div>
        </div>

        <div className="py-3 bg-[#F2E8DB]/40 border-t border-[#E8DCCB]/30 text-center">
          <p className="text-[9px] text-[#A67C52]/60 font-black tracking-[0.2em] uppercase">
            Designed for professional bakers
          </p>
        </div>
      </motion.div>
    </div>
  );
};

const InstructionsModal: React.FC<{ isOpen: boolean; onClose: () => void }> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;
  return (
    <div className="fixed inset-0 z-[3000] flex items-center justify-center p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-300">
      <motion.div 
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        className="bg-[#FFFBF7] w-full max-w-[320px] rounded-2xl overflow-hidden shadow-2xl border border-orange-100 p-8 text-center"
      >
        <div className="w-16 h-16 bg-orange-100 rounded-full flex items-center justify-center text-3xl mx-auto mb-6">✨</div>
        <h3 className="text-lg font-black text-[#8B5E3C] mb-4">使用小撇步</h3>
        <p className="text-sm font-bold text-[#A67C52] leading-relaxed mb-8">
          在筆記中包含<span className="text-[#8B5E3C]">「材料重量」</span>與<span className="text-[#8B5E3C]">「發酵/烘烤溫度」</span>，AI 解析出來的配方會更有條理喔！<br /><br />
          若有任何問題，歡迎點擊「聯絡作者」至 烘焙靈感箱 粉絲專頁與我聯繫！
        </p>
        <button 
          onClick={onClose}
          className="w-full py-3 bg-[#8B5E3C] text-white rounded-xl font-black text-sm shadow-sm hover:bg-[#724D31] transition-all active:scale-95"
        >
          我知道了！
        </button>
      </motion.div>
    </div>
  );
};

const Sidebar: React.FC<{ 
  isOpen: boolean; 
  onClose: () => void; 
  user: User | null; 
  onLogin: () => void; 
  onLogout: () => void;
  onDeleteAccount: () => void;
  subscriptionStatus: string;
  isAdmin: boolean;
  recipeCount: number;
  weeklyCount: number;
  onUpgrade: () => void;
  onShowInstructions: () => void;
  onShowHelp: () => void;
  isVip: boolean;
  subTypeLabel: string;
  aiUsage: { count: number };
  onNavigate: (view: AppView) => void;
}> = ({ isOpen, onClose, user, onLogin, onLogout, onDeleteAccount, subscriptionStatus, isAdmin, isVip, subTypeLabel, recipeCount, onUpgrade, onShowInstructions, onShowHelp, aiUsage, onNavigate }) => {
  const isPremiumUser = isVip || isAdmin || subscriptionStatus === 'active';

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Overlay */}
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/20 backdrop-blur-[2px] z-[2000]"
          />
          {/* Drawer Content */}
          <motion.div 
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', damping: 25, stiffness: 200 }}
            className="fixed top-0 left-0 bottom-0 w-[350px] max-w-[90vw] bg-[#FDF8F3] shadow-2xl z-[2001] flex flex-col font-sans overflow-y-auto overflow-x-hidden pb-10"
          >
            {/* Header / Logo Branding */}
            <div className="p-8 pb-4 flex flex-col items-center">
              <div className="flex items-center gap-2 mb-1">
                <h1 className="text-[#8B5E3C] font-black text-2xl tracking-tighter whitespace-nowrap">🍞 Linda's Recipe Box</h1>
              </div>
            </div>

            {/* Combined Info Block */}
            <div className="mx-6 p-6 bg-[#F2E8DB]/40 rounded-2xl border border-[#E8DCCB]/60 shadow-sm">
              <div className="space-y-5 text-left">
                {/* 第一行：方案狀態 */}
                <div className="flex items-center gap-3">
                  {isPremiumUser && <span className="text-xl">👑</span>}
                  <span className="text-lg font-black text-[#8B5A2B] tracking-[0.08em] leading-tight flex flex-wrap items-center">
                    <span>方案：</span>
                    {isPremiumUser ? (
                      <span className="flex items-center gap-1.5 flex-wrap">
                        <span>Premium 進階版</span>
                        {subTypeLabel && (
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold border ${
                            subTypeLabel.includes('試用中') 
                              ? 'bg-orange-50 text-orange-600 border-orange-200 animate-pulse-subtle' 
                              : 'bg-emerald-50 text-emerald-600 border-emerald-200'
                          }`}>
                            {subTypeLabel}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="flex items-center">Standard <span className="whitespace-nowrap ml-1">免費版</span></span>
                    )}
                  </span>
                </div>

                {/* 第二行：功能按鈕或狀態 */}
                <div 
                  onClick={!isPremiumUser ? onUpgrade : undefined}
                  className={`py-2 px-12 rounded-xl border-2 flex items-center justify-center gap-2 transition-all ${
                  isPremiumUser 
                    ? 'bg-emerald-100/50 border-emerald-400/30 shadow-[0_6px_16px_rgba(52,211,153,0.25)]' 
                    : 'bg-orange-100/40 border-orange-400/30 shadow-sm cursor-pointer hover:bg-orange-100'
                }`}>
                  <span className={`transform scale-75 ${isPremiumUser ? 'text-emerald-500' : 'text-orange-500'}`}>
                    {isPremiumUser ? '✨' : '🔥'}
                  </span>
                  <span className={`${isPremiumUser ? 'text-emerald-700' : 'text-orange-700'} text-[11px] sm:text-[12px] font-black italic tracking-wider whitespace-nowrap`}>
                    {isPremiumUser ? '無限功能已全數開放' : '升級解鎖無限靈感'}
                  </span>
                </div>

                {/* 方案詳情與進度 */}
                <div className="space-y-3 pt-5 border-t border-[#E8DCCB]/50">
                  <div className="flex justify-between items-baseline mb-1">
                    <p className="text-[#8B5A2B] text-xs font-bold opacity-70">食譜儲存量</p>
                    <div className="text-[#8B5A2B] text-sm font-black flex items-center gap-1">
                      <span>{recipeCount}</span>
                      <span className="opacity-40 font-normal">/</span>
                      {isPremiumUser ? (
                        <span className="font-extrabold text-[#8B5A2B] text-lg leading-none print-symbol-small">∞</span>
                      ) : (
                        <span className="opacity-40 font-normal">10</span>
                      )}
                    </div>
                  </div>

                  <div className="w-full h-2 bg-white/60 rounded-full overflow-hidden border border-[#E8DCCB]/20 shadow-inner">
                    <motion.div 
                      initial={{ width: 0 }}
                      animate={{ width: `${Math.min((recipeCount / (isPremiumUser ? 1000 : 10)) * 100, 100)}%` }}
                      className={`h-full ${isPremiumUser ? 'bg-emerald-400' : (recipeCount >= 10 ? 'bg-red-400' : 'bg-orange-400')}`}
                    />
                  </div>

                  {/* AI Usage Tracker */}
                  <div className="pt-2">
                    <div className="flex justify-between items-baseline mb-1">
                      <p className="text-[#8B5A2B] text-xs font-bold opacity-70">AI 解析使用量 (本月)</p>
                      <div className="text-[#8B5A2B] text-sm font-black flex items-center gap-1">
                        <span>{aiUsage.count}</span>
                        <span className="opacity-40 font-normal">/</span>
                        {isAdmin ? (
                          <span className="font-extrabold text-[#8B5A2B] text-lg leading-none print-symbol-small">∞</span>
                        ) : (
                          <span className="opacity-40 font-normal">{isPremiumUser ? AI_LIMITS.premiumMonthlyParse : AI_LIMITS.freeMonthlyParse}</span>
                        )}
                      </div>
                    </div>
                    <div className="w-full h-2 bg-white/60 rounded-full overflow-hidden border border-[#E8DCCB]/20 shadow-inner">
                      <motion.div 
                        initial={{ width: 0 }}
                        animate={{ width: `${isAdmin ? 0 : Math.min((aiUsage.count / (isPremiumUser ? AI_LIMITS.premiumMonthlyParse : AI_LIMITS.freeMonthlyParse)) * 100, 100)}%` }}
                        className={`h-full ${aiUsage.count >= (isPremiumUser ? AI_LIMITS.premiumMonthlyParse : AI_LIMITS.freeMonthlyParse) ? 'bg-red-400' : (isPremiumUser ? 'bg-emerald-400' : 'bg-orange-400')}`}
                      />
                    </div>
                  </div>
                  
                  {!isPremiumUser && (
                    <div className="space-y-4">
                      <button 
                        onClick={onUpgrade}
                        className="w-full mt-2 py-2.5 bg-orange-500 text-white rounded-xl text-xs font-black shadow-md hover:bg-orange-600 transition-all active:scale-95"
                      >
                        🚀 立即升級 Premium
                      </button>
                      <div className="flex flex-col items-center gap-1.5 py-1">
                        <div className="flex items-center gap-2 text-slate-400 opacity-60">
                          <CreditCard size={14} />
                          <div className="w-10 h-6 bg-slate-100 rounded border border-slate-200 flex items-center justify-center">
                            <span className="text-[8px] font-black tracking-tighter">LinePay</span>
                          </div>
                          <div className="w-10 h-6 bg-slate-100 rounded border border-slate-200 flex items-center justify-center">
                            <span className="text-[8px] font-black tracking-tighter">VISA</span>
                          </div>
                        </div>
                        <p className="text-[10px] text-slate-400 opacity-50 font-medium">支援多種安全支付方式</p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
            {/* Menu Items */}
            <div className="p-6 space-y-4">
              {/* Account Section */}
              {user && (
                <div className="bg-orange-50/50 p-4 rounded-[24px] border border-orange-100/50 shadow-sm mb-2">
                  <div className="flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-[10px] font-black text-orange-400 uppercase tracking-wider mb-0.5">當前帳戶</p>
                      <p className="text-xs font-black text-slate-700 truncate">{user.displayName || '烘焙愛好者'}</p>
                      <p className="text-[15px] font-bold text-slate-500 truncate mt-0.5">{user.email}</p>
                    </div>
                    {user.photoURL ? (
                      <img src={user.photoURL} alt="" className="w-12 h-12 rounded-full border-2 border-white shadow-sm object-cover shrink-0" />
                    ) : (
                      <div className="w-12 h-12 rounded-full bg-white flex items-center justify-center text-orange-300 border border-orange-50 shrink-0">
                        <UserIcon size={24} />
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Nav Links */}
              <div className="space-y-1">
                {isAdmin && (
                  <button 
                    onClick={() => {
                      onNavigate(AppView.ADMIN);
                      onClose();
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-red-600 font-black text-sm hover:bg-red-50 rounded-xl transition-all group border border-red-100 shadow-sm"
                  >
                    <div className="w-5 h-5 flex items-center justify-center text-base">⚙️</div>
                    <span>管理後台</span>
                  </button>
                )}

                <button 
                  onClick={() => {
                    onShowHelp();
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-orange-600 font-black text-sm hover:bg-orange-50 rounded-xl transition-all group border border-orange-100/50 shadow-sm"
                >
                  <div className="w-5 h-5 flex items-center justify-center text-base">❓</div>
                  <span>使用教學 / 快速上手</span>
                </button>

                <button 
                  onClick={() => {
                    onShowInstructions();
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-[#8B5E3C] font-black text-sm hover:bg-orange-50/50 rounded-xl transition-all group"
                >
                  <div className="w-5 h-5 flex items-center justify-center text-base">📖</div>
                  <span>大師筆記小撇步</span>
                </button>

                <button 
                  onClick={() => {
                    onUpgrade();
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-orange-600 font-black text-sm hover:bg-orange-50/50 rounded-xl transition-all group"
                >
                  <div className="w-5 h-5 flex items-center justify-center text-base">💎</div>
                  <span>訂閱說明與方案</span>
                </button>
                
                <button 
                  onClick={() => {
                    window.open("https://www.facebook.com/BakingInspirationBox", "_blank");
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-[#8B5E3C] font-black text-sm hover:bg-orange-50/50 rounded-xl transition-all group"
                >
                  <div className="w-5 h-5 flex items-center justify-center text-base shrink-0">📱</div>
                  <span>聯絡作者</span>
                </button>
              </div>

              {/* Login/Logout at bottom of list */}
              <div className="pt-4 border-t border-orange-100/20">
                {!user ? (
                  <button 
                    onClick={() => { onLogin(); onClose(); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-[#8B5E3C] font-black text-sm hover:bg-orange-50 rounded-xl transition-all"
                  >
                    <LogIn size={18} />
                    <span>Google 快速登入</span>
                  </button>
                ) : (
                  <button 
                    onClick={() => { onLogout(); onClose(); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-red-400 font-bold text-sm hover:bg-red-50 rounded-xl transition-all"
                  >
                    <LogOut size={18} />
                    <span>登出帳號</span>
                  </button>
                )}
                {user && !isAdmin && (
                  <button
                    onClick={() => { onDeleteAccount(); onClose(); }}
                    className="w-full px-4 py-2 text-slate-400 font-bold text-xs hover:text-red-500 hover:bg-red-50 rounded-xl transition-all text-left"
                  >
                    刪除帳號
                  </button>
                )}
              </div>
            </div>

            {/* 廣告位 placeholder (僅在免費版顯示) */}
            {!isPremiumUser && (
              <div className="mx-6 mb-6 mt-4 h-[100px] bg-[#F2E8DB]/30 rounded-2xl flex flex-col items-center justify-center border-2 border-dashed border-[#E8DCCB]/60 shadow-sm shrink-0">
                <span className="text-[10px] font-black text-slate-400 uppercase tracking-[0.2em]">廣告位</span>
                <span className="text-[9px] font-bold text-slate-400 mt-1">(免費版限定)</span>
              </div>
            )}

            {/* Footer */}
            <div className="p-6 border-t border-orange-100/10 text-center space-y-2">
               <p className="text-[9px] text-slate-300 font-bold tracking-widest uppercase">版本 1.2.5 • 手作的溫度</p>
              <div className="text-[10px] font-bold text-slate-400 tracking-tighter text-center">
                © 2026 Linda's Recipe Box. All rights reserved.
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};


// ---------------- 分割重量：支援多種麵團／內餡 ----------------
type SplitWeightKind = 'dough' | 'filling' | 'crust' | 'oilPaste';

const SPLIT_WEIGHT_FIELDS: Record<SplitWeightKind, { weight: keyof Recipe; name: keyof Recipe; extras: keyof Recipe }> = {
  dough: { weight: 'doughWeight', name: 'doughWeightName', extras: 'extraDoughWeights' },
  filling: { weight: 'fillingWeight', name: 'fillingWeightName', extras: 'extraFillingWeights' },
  crust: { weight: 'crustWeight', name: 'crustWeightName', extras: 'extraCrustWeights' },
  oilPaste: { weight: 'oilPasteWeight', name: 'oilPasteWeightName', extras: 'extraOilPasteWeights' },
};

const normalizeSplitWeights = (list: any): SplitWeight[] =>
  Array.isArray(list)
    ? list
        .map((w: any) => ({ name: String(w?.name ?? '').trim(), weight: String(w?.weight ?? '').trim() }))
        .filter((w: SplitWeight) => w.name || w.weight)
    : [];

// 取出要顯示的所有重量（第一種 + 其他），只留有填數字的
const getSplitWeightEntries = (r: Partial<Recipe>, kind: SplitWeightKind): SplitWeight[] => {
  const f = SPLIT_WEIGHT_FIELDS[kind];
  const primary: SplitWeight = { name: String((r as any)[f.name] || ''), weight: String((r as any)[f.weight] ?? '') };
  const extras: SplitWeight[] = (r as any)[f.extras] || [];
  return [primary, ...extras].filter(w => w.weight !== '' && Number(w.weight) > 0);
};

const SplitWeightEditor: React.FC<{
  label: string;
  addLabel: string;
  namePlaceholder: string;
  primaryWeight: string | number | undefined;
  primaryName: string | undefined;
  extras: SplitWeight[] | undefined;
  onPrimaryWeight: (v: string) => void;
  onPrimaryName: (v: string) => void;
  onExtras: (list: SplitWeight[]) => void;
}> = ({ label, addLabel, namePlaceholder, primaryWeight, primaryName, extras, onPrimaryWeight, onPrimaryName, onExtras }) => {
  const list = extras || [];
  const hasMultiple = list.length > 0;
  const inputClass = "px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold";
  return (
    <div className="relative space-y-2">
      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">{label}</label>
      <div className="flex gap-2">
        {hasMultiple && (
          <input type="text" value={primaryName ?? ''} onChange={e => onPrimaryName(e.target.value)} placeholder={namePlaceholder} className={`${inputClass} flex-1 min-w-0 text-left`} />
        )}
        <input type="text" value={primaryWeight ?? ''} onChange={e => onPrimaryWeight(e.target.value)} placeholder="克數" className={`${inputClass} text-center ${hasMultiple ? 'w-28 shrink-0' : 'w-full'}`} />
        {hasMultiple && <div className="w-9 shrink-0" />}
      </div>
      {list.map((item, idx) => (
        <div key={idx} className="flex gap-2 items-center">
          <input type="text" value={item.name} onChange={e => onExtras(list.map((w, i) => i === idx ? { ...w, name: e.target.value } : w))} placeholder={namePlaceholder} className={`${inputClass} flex-1 min-w-0 text-left`} />
          <input type="text" value={item.weight} onChange={e => onExtras(list.map((w, i) => i === idx ? { ...w, weight: e.target.value } : w))} placeholder="克數" className={`${inputClass} w-28 shrink-0 text-center`} />
          <button type="button" onClick={() => onExtras(list.filter((_, i) => i !== idx))} className="w-9 h-9 shrink-0 rounded-full bg-white border border-slate-200 text-slate-400 hover:text-red-500 flex items-center justify-center" aria-label="刪除這一項">
            <X size={16} />
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onExtras([...list, { name: '', weight: '' }])} className="text-xs font-black text-orange-600 bg-orange-50 border border-orange-100 px-3 py-1.5 rounded-xl hover:bg-orange-100 transition-all active:scale-95">
        ＋ {addLabel}
      </button>
    </div>
  );
};

// ---------------- 從步驟抓「發酵／鬆弛／醒麵」放進發酵時序 ----------------
const STAGE_PREFIX = '(基本|中間|最後|最終|一次|二次|三次|第[一二三]次|冷藏|冷凍|室溫|常溫|低溫|隔夜|滾圓|分割後|分割|整形後|整型後|整形前|整型前|桌上)';
const STAGE_KIND = '(發酵|鬆弛|醒麵糰|醒麵團|醒麵)';
const STAGE_TIME = '(\\d+(?:\\.\\d+)?(?:\\s*[~～\\-－到至]\\s*\\d+(?:\\.\\d+)?)?)\\s*(分鐘|分|mins?|小時|hrs?|h)(?![a-z])';
// 「最後發酵 50 分鐘」「鬆弛約 10~15min」
const STAGE_AFTER_REGEX = new RegExp(`${STAGE_PREFIX}?\\s*${STAGE_KIND}[^0-9。；;\\n]{0,10}?${STAGE_TIME}`, 'gi');
// 「冷藏 30 分鐘鬆弛」「60 分鐘發酵」
const STAGE_BEFORE_REGEX = new RegExp(`${STAGE_PREFIX}?\\s*${STAGE_TIME}[^\\d。，,；;\\n]{0,3}?${STAGE_KIND}`, 'gi');
const PREFIX_ONLY_REGEX = new RegExp(`^${STAGE_PREFIX}`);

const normalizeStageTime = (t: string) => t.replace(/\s+/g, '').replace(/[～到至－\-]/g, '~');
const toTimeUnit = (u: string): '分鐘' | '小時' => (/^(小時|hrs?|h)$/i.test(u) ? '小時' : '分鐘');

const extractFermentationStages = (texts: (string | undefined)[]): FermentationStage[] => {
  const found: { stage: FermentationStage; pos: number }[] = [];
  texts.forEach((raw, ti) => {
    const text = String(raw || '').replace(/^\[SECTION\]/, '');
    const add = (prefix: string, kindRaw: string, timeRaw: string, unitRaw: string, index: number, length: number) => {
      const kind = kindRaw.startsWith('醒') ? '醒麵' : kindRaw;
      const name = `${prefix || ''}${kind}`;
      const time = normalizeStageTime(timeRaw);
      // 同一句裡的溫度、濕度（例如「最後發酵 50 分鐘，35°C、濕度 85%」）
      const clauseEnd = text.slice(index + length).search(/[。；;\n]/);
      const after = text.slice(index + length, clauseEnd < 0 ? index + length + 25 : index + length + Math.min(clauseEnd, 25));
      const before = text.slice(Math.max(0, index - 12), index);
      const around = `${before} ${after}`;
      const tempMatch = around.match(/(\d+(?:\s*[~～\-－]\s*\d+)?)\s*(?:°\s*C|℃|度|°)/i);
      const humMatch = around.match(/(\d+(?:\s*[~～\-－]\s*\d+)?)\s*%/);
      let temperature = tempMatch ? normalizeStageTime(tempMatch[1]) : '';
      if (!temperature && /冷藏/.test(prefix || '')) temperature = '4';
      const humidity = humMatch ? `${normalizeStageTime(humMatch[1])}%` : '';
      if (!found.some(f => f.stage.name === name && f.stage.time === time)) {
        found.push({ stage: { name, time, timeUnit: toTimeUnit(unitRaw), temperature, humidity }, pos: ti * 100000 + index });
      }
    };
    let m: RegExpExecArray | null;
    const used: [number, number][] = [];
    STAGE_AFTER_REGEX.lastIndex = 0;
    while ((m = STAGE_AFTER_REGEX.exec(text)) !== null) {
      used.push([m.index, m.index + m[0].length]);
      add(m[1], m[2], m[3], m[4], m.index, m[0].length);
    }
    STAGE_BEFORE_REGEX.lastIndex = 0;
    while ((m = STAGE_BEFORE_REGEX.exec(text)) !== null) {
      const start = m.index, end = m.index + m[0].length;
      // 這段時間已經被「發酵 60 分鐘」這種寫法用掉了，就不要再算一次
      if (used.some(([a, b]) => start < b && end > a)) continue;
      add(m[1], m[4], m[2], m[3], m.index, m[0].length);
    }
  });
  return found.sort((a, b) => a.pos - b.pos).map(f => f.stage);
};

const isEmptyFermentationStage = (s: FermentationStage) => !String(s.time || '').trim() && !String(s.temperature || '').trim() && !String(s.humidity || '').trim();
const stageKindOf = (name: string) => (/鬆弛/.test(name || '') ? '鬆弛' : /醒麵/.test(name || '') ? '醒麵' : /發酵/.test(name || '') ? '發酵' : '');

// 把步驟裡找到、但發酵時序還沒有的階段加進去，並依步驟出現的先後排序
const mergeFermentationStages = (stages: FermentationStage[] | undefined, instructions: string[] | undefined, notes?: string): { stages: FermentationStage[]; added: number } => {
  const current = (stages || []).filter(s => !isEmptyFermentationStage(s));
  const detected = extractFermentationStages([...(instructions || []), notes]);
  const sameTime = (a: string, b: string) => normalizeStageTime(String(a || '')) === normalizeStageTime(String(b || ''));
  const missing = detected.filter(d => !current.some(c => {
    if (String(c.name || '').trim() === d.name) return true;
    const ck = stageKindOf(c.name);
    return ck !== '' && ck === stageKindOf(d.name) && sameTime(c.time, d.time);
  }));
  if (missing.length === 0) return { stages: stages || [], added: 0 };
  const fullText = (instructions || []).join('\n');
  const positionOf = (s: FermentationStage) => {
    const bare = s.name.replace(PREFIX_ONLY_REGEX, '');
    const candidates = [s.name, bare && s.time ? `${bare}` : ''].filter(Boolean);
    for (const c of candidates) {
      const i = fullText.indexOf(c);
      if (i >= 0) return i;
    }
    return -1;
  };
  const all = [...current, ...missing];
  let last = -1;
  const withPos = all.map((s, idx) => {
    let pos = positionOf(s);
    if (pos < 0) pos = idx < current.length ? last + 0.5 : Number.MAX_SAFE_INTEGER;
    last = pos;
    return { s, pos, idx };
  });
  withPos.sort((a, b) => a.pos - b.pos || a.idx - b.idx);
  return { stages: withPos.map(w => w.s), added: missing.length };
};

// ---------------- 所需器具 ----------------
const COMMON_EQUIPMENT = ['攪拌機', '打蛋器', '刮刀', '刮板', '擀麵棍', '篩網', '溫度計', '擠花袋', '烘焙紙', '噴水器', '發酵布', '割紋刀'];

const normalizeEquipment = (list: unknown): string[] => {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  list.forEach(item => {
    const name = String(item ?? '').trim();
    if (name && !seen.has(name)) { seen.add(name); out.push(name); }
  });
  return out;
};

const EquipmentEditor: React.FC<{ items: string[] | undefined; onChange: (list: string[]) => void }> = ({ items, onChange }) => {
  const list = items || [];
  const inputClass = "px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold";
  const suggestions = COMMON_EQUIPMENT.filter(name => !list.some(item => item.trim() === name));
  return (
    <div className="space-y-2">
      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">🧰 所需器具</label>
      {list.map((item, idx) => (
        <div key={idx} className="flex gap-2 items-center">
          <input
            type="text"
            value={item}
            onChange={e => onChange(list.map((w, i) => i === idx ? e.target.value : w))}
            placeholder="例如：SN 擠花嘴 #8"
            className={`${inputClass} flex-1 min-w-0`}
          />
          <button type="button" onClick={() => onChange(list.filter((_, i) => i !== idx))} className="w-9 h-9 shrink-0 rounded-full bg-white border border-slate-200 text-slate-400 hover:text-red-500 flex items-center justify-center" aria-label="刪除這個器具">
            <X size={16} />
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange([...list, ''])} className="text-xs font-black text-orange-600 bg-orange-50 border border-orange-100 px-3 py-1.5 rounded-xl hover:bg-orange-100 transition-all active:scale-95">
        ＋ 新增器具
      </button>
      {suggestions.length > 0 && (
        <div className="pt-1">
          <div className="text-[11px] font-bold text-slate-400 ml-1 mb-1.5">常用器具，點一下就加入：</div>
          <div className="flex flex-wrap gap-1.5">
            {suggestions.map(name => (
              <button
                key={name}
                type="button"
                onClick={() => onChange([...list.filter(item => item.trim()), name])}
                className="text-xs font-bold text-slate-500 bg-white border border-slate-200 px-2.5 py-1 rounded-full hover:border-orange-300 hover:text-orange-600 transition-all active:scale-95"
              >
                ＋ {name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};


// ---------------- 各頁的「？」使用說明 ----------------
type PageHelpTip = { icon: string; title: string; text: string };
const PAGE_HELP: Partial<Record<AppView, { title: string; tips: PageHelpTip[] }>> = {
  [AppView.LIST]: {
    title: '首頁怎麼用',
    tips: [
      { icon: '🔍', title: '搜尋食譜', text: '輸入食譜名稱或材料（例如「奶油」）。輸入「#」加標籤名稱可以依標籤找，也可以直接點下方的熱門標籤。' },
      { icon: '🤖', title: 'AI 問答', text: '在搜尋框打一個問題，再按「AI 問答」，AI 會依照你的食譜和筆記回答，並附上參考來源，點一下就能打開。問得越具體越準，例如「蝶豆花吐司的烤溫」。' },
      { icon: '📂', title: '分類與排序', text: '用分類按鈕篩選食譜，「⏳ 待嘗試」可以看還沒做過的，「📷 沒有照片」可以挑出還沒放照片的。排序可以依建立日期、最後修改、分類或標題。' },
      { icon: '💾', title: '備份', text: '看到「已安全備份至雲端」代表登入後會自動同步。「匯出備份」可以把所有食譜存成檔案，「匯入備份」可以從檔案還原。' },
      { icon: '☰', title: '選單', text: '左上角的選單可以登入／登出、查看會員方案和本月 AI 使用次數。' },
    ],
  },
  [AppView.CREATE]: {
    title: '新增食譜怎麼用',
    tips: [
      { icon: '✨', title: 'AI 自動填寫', text: '在「AI 快速筆記助手」貼上文字，或按「上傳照片或 PDF」，也可以直接從資料夾把檔案拖曳到框框裡，或複製圖片後在文字框按 Ctrl＋V 貼上（一次最多 8 張／頁），再按「AI 即刻解析」，材料、步驟、發酵和烤溫會自動填好。照片裡有成品照的話，也會自動裁成封面。' },
      { icon: '📸', title: '作品照片', text: '點照片框上傳，或在 FB、網頁對圖片按「複製圖片」後，點一下照片框按 Ctrl＋V 貼上，也可以按「📋 貼上複製的圖片」。' },
      { icon: '✅', title: '存檔前核對', text: 'AI 偶爾會看錯數字，存檔前請檢查材料重量、小數點、烤溫和時間。' },
      { icon: '⚖️', title: '分割重量', text: '填分割後一個麵團或內餡的重量。按「＋ 新增」可以填好幾種，例如雙色麵團、彩色月餅的不同油皮。' },
      { icon: '🧰', title: '所需器具', text: '在「模具規格」下方列出要用的器具，按「＋ 新增器具」自己輸入，或點常用器具一鍵加入。AI 解析時也會自動抓出來。' },
      { icon: '⏲️', title: '發酵與烤溫', text: '「發酵時序」可以新增多個階段（鬆弛也放這裡；舊食譜可以按「🔍 從步驟找發酵／鬆弛」自動加入），「烤溫設定」可以填上下火和時間。' },
      { icon: '🕒', title: '草稿', text: '編輯時會自動存草稿，不小心離開的話，按「還原最近草稿」就能找回來。' },
      { icon: '⚙️', title: '分類管理', text: '右上角的「分類管理」可以新增分類、子分類，並調整順序。' },
    ],
  },
  [AppView.DETAIL]: {
    title: '食譜頁怎麼用',
    tips: [
      { icon: '✔️', title: '勾選步驟', text: '製作時點一下步驟就能打勾，方便追蹤做到哪裡。做完按「重置進度」可以清除勾選。' },
      { icon: '🧰', title: '準備器具', text: '「所需器具」可以一樣一樣點來打勾，確認都準備好再開始。列印時會變成方框清單。' },
      { icon: '📝', title: '實作紀錄', text: '每次做完可以按「＋ 新增紀錄」，記下日期、評分、心得和成品照，下次調整配方時很好用。' },
      { icon: '🖨️', title: '列印／存 PDF', text: '按「列印 / 存為 PDF」可以印出食譜，或存成 PDF 帶進廚房。' },
      { icon: '✏️', title: '編輯或刪除', text: '頁面下方的「編輯配方」可以修改內容；「刪除配方」會永久刪除，請小心使用。' },
    ],
  },
  [AppView.SCALING]: {
    title: '換算怎麼用',
    tips: [
      { icon: '1️⃣', title: '選擇食譜', text: '先在上方選一份要換算的食譜。' },
      { icon: '2️⃣', title: '產量換算', text: '在「目標產出」填你想做的數量，所有材料會自動依比例換算。' },
      { icon: '3️⃣', title: '模具換算', text: '想換模具時，填「原本食譜模具」和「我要用的模具」的形狀與尺寸（圓形填直徑、方形填長寬），會算出換算倍率，圓形和方形也能互換。' },
      { icon: '📋', title: '換算結果', text: '下方的「換算結果清單」會依區塊列出換算後的重量，也可以列印或存成 PDF。' },
    ],
  },
  [AppView.COLLECTION]: {
    title: '收集（烘焙知識庫）怎麼用',
    tips: [
      { icon: '✍️', title: '新增心得或技巧', text: '填標題、老師名稱和重點內容，可以附上圖片（上傳、拖曳或直接貼上都可以）。' },
      { icon: '✨', title: 'AI 整理', text: '把 Line 訊息或網頁內容貼進框框，按「AI 即刻解析」，會自動整理出標題和老師名稱，內容保留原文。' },
      { icon: '🔍', title: '搜尋筆記', text: '可以依標題、內容或老師名稱搜尋。' },
      { icon: '🤖', title: '也能問 AI', text: '這裡的筆記也會被首頁的「AI 問答」參考，記越多，AI 回答得越完整。' },
    ],
  },
  [AppView.MANAGE_CATEGORIES]: {
    title: '分類管理怎麼用',
    tips: [
      { icon: '➕', title: '新增分類', text: '在上方輸入框輸入分類名稱，例如「甜點」「抹醬」，就能新增。' },
      { icon: '↕️', title: '調整順序', text: '用「上移」「下移」調整分類在首頁和表單中的順序。' },
      { icon: '🗂️', title: '子分類', text: '每個分類底下可以再新增子分類，例如「麵包」底下分「吐司」「歐式」。' },
      { icon: '🗑️', title: '刪除', text: '刪除分類前會提醒你還有幾份食譜在裡面，請確認後再刪。' },
    ],
  },
};
PAGE_HELP[AppView.EDIT] = PAGE_HELP[AppView.CREATE];

const PageHelpModal: React.FC<{ view: AppView; onClose: () => void }> = ({ view, onClose }) => {
  const help = PAGE_HELP[view];
  if (!help) return null;
  return (
    <div className="fixed inset-0 z-[5000] flex items-end sm:items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm print:hidden" onClick={onClose}>
      <motion.div
        initial={{ scale: 0.95, opacity: 0, y: 20 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        className="bg-white rounded-[32px] shadow-2xl w-full max-w-md overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="bg-gradient-to-r from-orange-500 to-orange-600 px-6 py-5 flex items-center justify-between">
          <h3 className="text-white font-black text-lg flex items-center gap-3">
            <span className="bg-white/20 w-9 h-9 rounded-xl flex items-center justify-center text-xl">❓</span>
            {help.title}
          </h3>
          <button onClick={onClose} className="bg-white/20 hover:bg-white/40 text-white w-9 h-9 rounded-xl flex items-center justify-center" aria-label="關閉說明">
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-6 space-y-5 max-h-[65vh] overflow-y-auto custom-scrollbar-thin">
          {help.tips.map((tip, i) => (
            <div key={i} className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-2xl bg-orange-50 border border-orange-100 flex items-center justify-center text-xl shrink-0">{tip.icon}</div>
              <div className="pt-0.5">
                <p className="font-black text-slate-800 text-base leading-tight mb-1">{tip.title}</p>
                <p className="text-sm text-slate-500 font-bold leading-relaxed">{tip.text}</p>
              </div>
            </div>
          ))}
          <button onClick={onClose} className="w-full py-4 bg-[#E67E22] text-white rounded-2xl font-black text-base shadow-lg shadow-orange-200 hover:bg-orange-600 active:scale-95 transition-all">
            我知道了
          </button>
        </div>
      </motion.div>
    </div>
  );
};


// 雲端存檔失敗時，依原因給出看得懂的提示
const cloudSaveErrorMessage = (error: any, fallback: string): string => {
  const text = String(error?.message || error?.code || '');
  if (/maximum allowed size|exceeds|too large|1048576/i.test(text)) return '食譜資料太大（多半是照片太多或太大），請刪除部分照片後再存';
  if (/permission|insufficient/i.test(text)) return '沒有存檔權限，請重新登入後再試';
  if (/unavailable|offline|network/i.test(text)) return '網路連線不穩，請確認網路後再存一次';
  return fallback;
};


// ---------------- 會員狀態（跟後端 ai.ts 的 isPremium 規則一致） ----------------
// 付費會員以「到期日」為準，過期就自動變回免費版；試用、永久 VIP、管理員另外判斷
const getMembershipStatus = (data: any, isAdminUser: boolean) => {
  const now = Date.now();
  const isPermanentVip = data?.is_permanent_vip === true;
  const isTrialActive = typeof data?.trial_until === 'number' && data.trial_until > now;
  const expiresAt = typeof data?.subscriptionExpiresAt === 'number' ? data.subscriptionExpiresAt : null;
  const isPaidActive = expiresAt !== null && expiresAt > now;
  return {
    active: isAdminUser || isPermanentVip || isTrialActive || isPaidActive,
    isPermanentVip,
    isTrialActive,
    isPaidActive,
    expiresAt,
    trialDaysLeft: isTrialActive ? Math.ceil((data.trial_until - now) / (24 * 60 * 60 * 1000)) : 0,
  };
};

const formatDateTW = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};

const App: React.FC = () => {
  const [user, setUser] = useState<User | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isCategoriesReady, setIsCategoriesReady] = useState(false);
  const [isSettingsReady, setIsSettingsReady] = useState(false);
  const [isRecipesLoading, setIsRecipesLoading] = useState(true);
  const [hasSyncedCloud, setHasSyncedCloud] = useState(false);
  const isSyncingFromCloud = useRef(false);
  const autoSaveTimerRef = useRef<any>(null);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [categories, setCategories] = useState<Category[]>(DEFAULT_CATEGORIES);
  const [knowledge, setKnowledge] = useState<Knowledge[]>(DEFAULT_KNOWLEDGE);
  const [resources, setResources] = useState<Resource[]>([]);
  
  const [isVip, setIsVip] = useState(false);
  const [subscriptionStatus, setSubscriptionStatus] = useState<'free' | 'active'>('free');
  const [subTypeLabel, setSubTypeLabel] = useState('一般用戶');
  const [aiUsage, setAiUsage] = useState({ date: '', count: 0 });
  const [aiQaUsage, setAiQaUsage] = useState<{ date: string; count: number; week?: string; weekCount?: number }>({ date: '', count: 0 });
  const [isCheckoutLoading, setIsCheckoutLoading] = useState(false);

  // 藍新金流付費跳轉處理
  const handleCheckout = async (planType: 'monthly' | 'yearly' | 'permanent') => {
    if (!user) {
      showToast("🔑 請先登入帳號再進行訂閱。");
      handleLogin();
      return;
    }
    setIsCheckoutLoading(true);
    try {
      const createPaymentFn = httpsCallable(functions, 'createPayment');
      const res = await createPaymentFn({ planType, email: user.email });
      const { MerchantID, TradeInfo, TradeSha, Version, newebpayUrl } = res.data as any;
      
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = newebpayUrl;
      
      const fields = { MerchantID, TradeInfo, TradeSha, Version };
      Object.entries(fields).forEach(([key, val]) => {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = key;
        input.value = val;
        form.appendChild(input);
      });
      
      document.body.appendChild(form);
      form.submit();
    } catch (err: any) {
      console.error("Checkout Error:", err);
      alert(err.message || "建立交易失敗，請稍後再試。");
    } finally {
      setIsCheckoutLoading(false);
    }
  };

  // 監聽付款成功導回參數
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('payment') === 'success') {
      showToast("🎉 付款完成！您的 Premium 權限已成功啟用！");
      // 清除參數保持網址乾淨
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);
  const [newSubCatInputs, setNewSubCatInputs] = useState<Record<string, string>>({});
  const [, setIsCloudSyncEnabled] = useState(false);
  const [view, setView] = useState<AppView>(AppView.LIST);
  const [isSubscriptionModalOpen, setIsSubscriptionModalOpen] = useState(false);
  const [subscriptionModalMessage, setSubscriptionModalMessage] = useState<string | undefined>(undefined);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isInstructionsOpen, setIsInstructionsOpen] = useState(false);
  const [isHelpModalOpen, setIsHelpModalOpen] = useState(false);
  const [isPageHelpOpen, setIsPageHelpOpen] = useState(false);
  const [isDeleteAccountOpen, setIsDeleteAccountOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  // 刪除帳號期間停止所有寫入雲端的動作，避免刪掉的資料又被寫回去
  const accountDeletingRef = useRef(false);
  const [suppressUpgradeModal, setSuppressUpgradeModal] = useState(false);

  const recipeStats = useMemo(() => {
    const total = recipes.length;
    const now = Date.now();
    const oneWeekMs = 7 * 24 * 60 * 60 * 1000;
    const weekly = recipes.filter(r => (now - r.createdAt) < oneWeekMs).length;
    return { total, weekly };
  }, [recipes]);

  const isAdmin = useMemo(() => {
    if (!user?.email) return false;
    const email = user.email.toLowerCase().trim();
    return email === 'linda6623@gmail.com' || email === 'linda6623@gamil.com';
  }, [user]);

  // 定義統一的進階判斷
  const isPremiumUser = isVip || subscriptionStatus === 'active' || isAdmin;

  // 免費版最多 10 份食譜。會員到期後若食譜超過上限：可以瀏覽全部，但不能新增、編輯或刪除
  const FREE_RECIPE_LIMIT = 10;
  const isReadOnlyMember = !!user && !isPremiumUser && recipes.length > FREE_RECIPE_LIMIT;
  const READ_ONLY_MESSAGE = '會員已到期，目前可以瀏覽所有食譜；續訂後即可新增、編輯與刪除食譜。';
  // 唯讀時擋下修改動作，回傳 true 代表已擋下
  const blockIfReadOnly = () => {
    if (!isReadOnlyMember) return false;
    triggerUpgradePrompt(true, READ_ONLY_MESSAGE);
    return true;
  };

  const triggerUpgradePrompt = (force = false, message?: string) => {
    // 優先檢查進階權限
    if (isPremiumUser) return;
    if (!force && suppressUpgradeModal) return;
    setSubscriptionModalMessage(message);
    setIsSubscriptionModalOpen(true);
  };

  useEffect(() => {
    if (isAdmin) {
      setIsVip(true);
      setSubscriptionStatus('active');
      setIsCloudSyncEnabled(true);
    }
  }, [isAdmin]);
  const [selectedRecipe, setSelectedRecipe] = useState<Recipe | null>(null);
  const [adminUsers, setAdminUsers] = useState<any[]>([]);
  const [adminLoading, setAdminLoading] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [knowledgeSearchQuery, setKnowledgeSearchQuery] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [isAiQaMode, setIsAiQaMode] = useState(false);
  const [aiQaLoading, setAiQaLoading] = useState(false);
  const [aiQaResult, setAiQaResult] = useState<{ answer: string; references: { type: '食譜' | '筆記'; id: string; title: string }[] } | null>(null);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [expandedNoteIds, setExpandedNoteIds] = useState<Record<string, boolean>>({});
  
  // Debounce for search
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
      if (searchQuery.trim().length > 1) {
        setSearchHistory(prev => {
          const filtered = prev.filter(h => h !== searchQuery.trim());
          return [searchQuery.trim(), ...filtered].slice(0, 5);
        });
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const [activeCategory, setActiveCategory] = useState<string>('全部');
  const [activeSubCategory, setActiveSubCategory] = useState<string>('');
  const [sortBy, setSortBy] = useState<'createdAt' | 'updatedAt' | 'category' | 'title'>('createdAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [isAiParsing, setIsAiParsing] = useState(false);
  const [smartPasteText, setSmartPasteText] = useState('');
  // 照片解析：使用者選的食譜照片（已壓縮的 JPEG data URL）
  const [pasteImages, setPasteImages] = useState<{ id: string; dataUrl: string }[]>([]);
  // 食譜頁「所需器具」勾選清單（只是準備時用，不存檔；換食譜就清空）
  const [checkedEquipment, setCheckedEquipment] = useState<string[]>([]);
  const [viewerImage, setViewerImage] = useState<string | null>(null);
  useEffect(() => { setCheckedEquipment([]); setViewerImage(null); }, [selectedRecipe?.id, view]);
  const [isPasteDragOver, setIsPasteDragOver] = useState(false);
  const pasteDragDepth = useRef(0);
  const [isPreparingImages, setIsPreparingImages] = useState(false);
  const pasteImageInputRef = useRef<HTMLInputElement>(null);

  const [completedSteps, setCompletedSteps] = useState<Record<string, number[]>>({});

  // Firebase Auth Listener
  useEffect(() => {
    console.clear();
    console.log("烘焙百寶箱已啟動，正在初始化 Firebase...");
    
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      console.log("Auth state changed:", u ? `User logged in (UID: ${u.uid})` : "No user logged in");
      setUser(u);
      
      // 登入或切換帳號時，立即重置權限狀態，確保不使用舊快取
      setIsVip(false);
      setSubscriptionStatus('free');
      setIsCloudSyncEnabled(false);
      setSubTypeLabel('一般用戶');
      
      setIsAuthReady(true);
      setIsCategoriesReady(false); // Reset readiness on auth change
      setIsSettingsReady(false);
      setIsRecipesLoading(true);
      setHasSyncedCloud(false);
    });
    return unsubscribe;
  }, []);

  // Firestore Sync - Recipes
  useEffect(() => {
    // 1. Auth Guard & Sequential Check
    // We must wait for auth to be determined, and if logged in, wait for categories/settings
    if (!isAuthReady) return;
    if (user && (!isCategoriesReady || !isSettingsReady)) return; 

    setIsRecipesLoading(true);

    // 2. Forced Cache Conflict Resolution
    // If logged in, strictly use Firebase (bypass LocalStorage entirely)
    if (user) {
      console.log("雲端同步啟動，正在抓取 UID:", user.uid);
      const q = query(collection(db, 'recipes'), where('author_id', '==', user.uid));
      
      const unsubscribe = onSnapshot(q, (snapshot) => {
        const docs = snapshot.docs.map(d => ({ ...d.data(), id: d.id } as Recipe));
        
        // Deduplicate docs by ID before setting state
        const uniqueDocs = Array.from(new Map(docs.map(item => [item.id, item])).values());

        if (uniqueDocs.length === 0) {
          console.log(`[Debug] 雲端回傳食譜數為 0，請檢查 UID: ${user.uid}`);
        }

        setRecipes(uniqueDocs);
        setIsRecipesLoading(false);
        if (!hasSyncedCloud) {
          showToast("☁️ 雲端食譜同步成功");
          setHasSyncedCloud(true);
        }
      }, (error) => {
        handleFirestoreError(error, OperationType.LIST, 'recipes');
        setIsRecipesLoading(false);
      });

      return () => unsubscribe();
    } else {
      // 3. Local Mode (Not Logged In)
      const localData = localStorage.getItem(STORAGE_KEY);
      if (localData) {
        const loaded: Recipe[] = JSON.parse(localData);
        // Deduplicate local storage data
        const uniqueLoaded = Array.from(new Map(loaded.map(item => [item.id, item])).values());
        setRecipes(uniqueLoaded);
      } else {
        setRecipes([]);
      }
      setIsRecipesLoading(false);
    }
  }, [user, isAuthReady, isCategoriesReady, isSettingsReady, isAdmin, isVip]);

  // Firestore Sync - Categories (Independent Collection)
  useEffect(() => {
    if (!isAuthReady) return;

    if (!user) {
      const localCats = localStorage.getItem(CATEGORIES_KEY);
      if (localCats) setCategories(JSON.parse(localCats));
      setIsCategoriesReady(true);
      return;
    }

    const docRef = doc(db, 'user_categories', user.uid);
    const unsubscribe = onSnapshot(docRef, (snapshot) => {
      if (accountDeletingRef.current) return;
      if (snapshot.exists()) {
        const data = snapshot.data();
        isSyncingFromCloud.current = true;
        if (data.categories) setCategories(data.categories);
        setTimeout(() => { isSyncingFromCloud.current = false; }, 100);
      }
      setIsCategoriesReady(true);
    }, (error) => {
      handleFirestoreError(error, OperationType.GET, `user_categories/${user.uid}`);
      setIsCategoriesReady(true); // Fallback to allow recipes to load even on error
    });

    return () => unsubscribe();
  }, [user, isAuthReady]);

  // Firestore Sync - Settings (Remaining settings)
  useEffect(() => {
    if (!isAuthReady || !user) {
      if (!user) {
        const localKnowledge = localStorage.getItem(KNOWLEDGE_KEY);
        if (localKnowledge) setKnowledge(JSON.parse(localKnowledge));
        const localSteps = localStorage.getItem(COMPLETED_STEPS_KEY);
        if (localSteps) setCompletedSteps(JSON.parse(localSteps));
        const localUsage = localStorage.getItem('local_ai_usage');
        if (localUsage) setAiUsage(JSON.parse(localUsage));
        const localQaUsage = localStorage.getItem('local_ai_qa_usage');
        if (localQaUsage) setAiQaUsage(JSON.parse(localQaUsage));
        setIsSettingsReady(true);
      }
      return;
    }

    const docRef = doc(db, 'userSettings', user.uid);
    const unsubscribe = onSnapshot(docRef, (snapshot) => {
      if (accountDeletingRef.current) return;
      if (snapshot.exists()) {
        const data = snapshot.data();
        isSyncingFromCloud.current = true;
        
        if (user && (!data.email || data.email !== user.email)) {
          saveUserSettings({ email: user.email });
        }

        // 舊帳號沒有註冊時間：用 Google 登入帳號真正的建立時間補上（只補一次）
        if (user && !data.createdAt && !data.created_at && user.metadata?.creationTime) {
          const created = new Date(user.metadata.creationTime).getTime();
          if (!Number.isNaN(created)) saveUserSettings({ createdAt: created });
        }

        // 若無試用期欄位，則為其初始化 15 天試用期
        if (data.trial_until === undefined) {
          const trialDuration = 15 * 24 * 60 * 60 * 1000;
          saveUserSettings({
            trial_until: Date.now() + trialDuration
          });
          return;
        }

        // 付費會員以到期日判斷，過期自動回到免費版
        const membership = getMembershipStatus(data, isAdmin);
        const subStatus: 'free' | 'active' = membership.active ? 'active' : 'free';

        setSubscriptionStatus(subStatus);
        setIsVip(subStatus === 'active');
        
        let label = '一般用戶';
        if (isAdmin) label = '超級管理員';
        else if (membership.isPermanentVip) label = '永久 VIP';
        else if (membership.isPaidActive && membership.expiresAt) label = `Premium 會員（${formatDateTW(membership.expiresAt)} 到期）`;
        else if (membership.isTrialActive) label = `試用中 (剩餘 ${membership.trialDaysLeft} 天)`;
        setSubTypeLabel(label);
        
        if (data.knowledge) setKnowledge(data.knowledge);
        if (data.completedSteps) setCompletedSteps(data.completedSteps);
        if (data.aiUsage) setAiUsage(data.aiUsage);
        if (data.aiQaUsage) setAiQaUsage(data.aiQaUsage);
        
        setIsCloudSyncEnabled(subStatus === 'active');
        setIsSettingsReady(true);
        setTimeout(() => { isSyncingFromCloud.current = false; }, 100);
      } else {
        // Doc doesn't exist yet, but settings are "ready" (with defaults)
        // 新登入使用者初始化 15 天試用期
        const trialDuration = 15 * 24 * 60 * 60 * 1000;
        saveUserSettings({
          email: user.email,
          trial_until: Date.now() + trialDuration,
          is_vip: false,
          subscriptionStatus: 'free',
          is_cloud_sync_enabled: true,
          aiQaUsage: { date: '', count: 0 },
          createdAt: Date.now()
        });

        setIsCloudSyncEnabled(true);
        setIsSettingsReady(true);
      }
    }, (error) => {
      handleFirestoreError(error, OperationType.GET, `userSettings/${user.uid}`);
      setIsSettingsReady(true); // Allow fallback even on error
    });

    return () => unsubscribe();
  }, [user, isAuthReady, isAdmin]);

  // Helper to sync categories to cloud immediately
  const syncCategoriesToCloud = async (newCategories: Category[]) => {
    if (accountDeletingRef.current) return;
    if (!user) {
      localStorage.setItem(CATEGORIES_KEY, JSON.stringify(newCategories));
      return;
    }
    try {
      await setDoc(doc(db, 'user_categories', user.uid), { 
        categories: newCategories,
        updatedAt: Date.now() 
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `user_categories/${user.uid}`);
    }
  };

  // Helper to save settings to Firestore
  const saveUserSettings = async (updates: any) => {
    if (!user || accountDeletingRef.current) return;
    try {
      await setDoc(doc(db, 'userSettings', user.uid), updates, { merge: true });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `userSettings/${user.uid}`);
    }
  };

  // Update LocalStorage and Firestore
  useEffect(() => {
    if (!isRecipesLoading) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(recipes));
    }
  }, [recipes, user, isRecipesLoading]);

  useEffect(() => {
    if (isCategoriesReady) {
      localStorage.setItem(CATEGORIES_KEY, JSON.stringify(categories));
    }
    // Categories are now synced explicitly in manage actions
  }, [categories, user, isCategoriesReady]);

  useEffect(() => {
    if (isSettingsReady) {
      localStorage.setItem(KNOWLEDGE_KEY, JSON.stringify(knowledge));
      if (user && !isSyncingFromCloud.current) {
        saveUserSettings({ knowledge });
      }
    }
  }, [knowledge, user, isSettingsReady]);

  useEffect(() => {
    if (isSettingsReady) {
      localStorage.setItem(COMPLETED_STEPS_KEY, JSON.stringify(completedSteps));
      if (user && !isSyncingFromCloud.current) {
        saveUserSettings({ completedSteps });
      }
    }
  }, [completedSteps, user, isSettingsReady]);

  useEffect(() => {
    if (isSettingsReady) {
      localStorage.setItem('local_ai_qa_usage', JSON.stringify(aiQaUsage));
      if (user && !isSyncingFromCloud.current) {
        saveUserSettings({ aiQaUsage });
      }
    }
  }, [aiQaUsage, user, isSettingsReady]);

  const handleLogin = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
      showToast("登入成功！");
    } catch (error) {
      console.error("Login Error:", error);
      showToast("登入失敗");
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText.trim() !== '刪除帳號') return;
    setIsDeletingAccount(true);
    accountDeletingRef.current = true;
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    try {
      const deleteFn = httpsCallable(functions, 'deleteMyAccount');
      await deleteFn({ confirm: '刪除帳號' });
      setIsDeleteAccountOpen(false);
      await handleLogout();
      showToast('帳號與資料已刪除，謝謝你使用烘焙靈感箱');
      // 等登出完成、畫面清空後再恢復（下一個登入的人才能正常存檔）
      setTimeout(() => { accountDeletingRef.current = false; }, 3000);
    } catch (error: any) {
      accountDeletingRef.current = false;
      console.error('Delete account error:', error);
      const msg = String(error?.message || '');
      showToast(/[\u4e00-\u9fff]/.test(msg) ? msg : '刪除失敗，請稍後再試或來信聯絡我們');
    } finally {
      setIsDeletingAccount(false);
    }
  };

  const handleLogout = async () => {
    try {
      await signOut(auth);
      showToast("已登出");
      setIsVip(false);
      setRecipes([]);
      setCategories(DEFAULT_CATEGORIES);
      setKnowledge([]);
      setCompletedSteps({});
      setAiUsage({ date: '', count: 0 });
      setAiQaUsage({ date: '', count: 0 });
      setHasSyncedCloud(false);
      
      // Clear local storage for privacy
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(CATEGORIES_KEY);
      localStorage.removeItem(KNOWLEDGE_KEY);
      localStorage.removeItem(RESOURCE_STORAGE_KEY);
      localStorage.removeItem(COMPLETED_STEPS_KEY);
      localStorage.removeItem('local_ai_usage');
      localStorage.removeItem('local_ai_qa_usage');
      
      setView(AppView.LIST);
    } catch (error) {
      console.error("Logout Error:", error);
    }
  };

  // Data Migration Logic
  useEffect(() => {
    const migrateData = async () => {
      if (!user || !isAuthReady) return;
      
      const migrationFlag = localStorage.getItem(`migrated_${user.uid}`);
      if (migrationFlag) return;

      const localRecipesRaw = localStorage.getItem(STORAGE_KEY);
      if (!localRecipesRaw) return;

      try {
        const localRecipes = JSON.parse(localRecipesRaw) as Recipe[];
        if (localRecipes.length === 0) return;

        showToast("正在遷移本地食譜至雲端...");
        
        for (const recipe of localRecipes) {
          let newRecipe = { 
            ...recipe, 
            uid: user.uid, 
            author_id: user.uid, 
            createdAt: recipe.createdAt || Date.now() 
          };
          try {
            await setDoc(doc(db, 'recipes', recipe.id), newRecipe);
          } catch (error: any) {
            const errorMsg = error?.message || String(error);
            if (error.code === 'permission-denied' || errorMsg.includes('permissions')) {
              // Collision with someone else's ID - generate new unique ID
              const newId = 'rec-' + Date.now() + Math.random().toString(36).substring(2, 7);
              newRecipe = { ...newRecipe, id: newId };
              try {
                await setDoc(doc(db, 'recipes', newId), newRecipe);
              } catch (e2) {
                console.error("Cloud migration backup storage failed", e2);
              }
            } else {
              console.error("Cloud migration failed for recipe", recipe.id, error);
            }
          }
        }

        // Migrate categories, knowledge, completedSteps
        const localCatsRaw = localStorage.getItem(CATEGORIES_KEY);
        if (localCatsRaw) {
          const localCats = JSON.parse(localCatsRaw);
          await saveUserSettings({ categories: localCats });
        }

        const localKnowledgeRaw = localStorage.getItem(KNOWLEDGE_KEY);
        if (localKnowledgeRaw) {
          const localKnowledge = JSON.parse(localKnowledgeRaw);
          await saveUserSettings({ knowledge: localKnowledge });
        }

        const localStepsRaw = localStorage.getItem(COMPLETED_STEPS_KEY);
        if (localStepsRaw) {
          const localSteps = JSON.parse(localStepsRaw);
          await saveUserSettings({ completedSteps: localSteps });
        }

        localStorage.setItem(`migrated_${user.uid}`, 'true');
        
        // Clear old local storage after migration
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(CATEGORIES_KEY);
        localStorage.removeItem(KNOWLEDGE_KEY);
        localStorage.removeItem(RESOURCE_STORAGE_KEY);
        localStorage.removeItem(COMPLETED_STEPS_KEY);
        
        showToast("遷移完成！");
      } catch (error) {
        console.error("Migration Error:", error);
        showToast("遷移失敗，請稍後再試");
      }
    };

    migrateData();
  }, [user, isAuthReady]);
  
  // Scaling states
  const [scalingRecipeId, setScalingRecipeId] = useState<string>('');
  const [targetQuantity, setTargetQuantity] = useState<number>(1);
  const [reverseScalingBase, setReverseScalingBase] = useState<{ sectionKey: string; index: number } | null>(null);
  const [isMoldPanelOpen, setIsMoldPanelOpen] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  
  // Mold scaling states - split into two independent objects
  const [sourceMold, setSourceMold] = useState({ type: 'circular' as 'circular' | 'rectangular', diameter: 0, height: 0, length: 0, width: 0 });
  const [targetMold, setTargetMold] = useState({ type: 'circular' as 'circular' | 'rectangular', diameter: 0, height: 0, length: 0, width: 0 });

  // Execution Log states
  const [isAddingLog, setIsAddingLog] = useState(false);
  const [newLog, setNewLog] = useState<Partial<ExecutionLog>>({ date: getTodayString(), rating: 5, feedback: '', photoUrl: '' });
  const logPhotoInputRef = useRef<HTMLInputElement>(null);
  const noteImageInputRef = useRef<HTMLInputElement>(null);

  const [newNote, setNewNote] = useState<{ title: string; content: string; master: string; image_url?: string }>({ title: '', content: '', master: '', image_url: '' });
  const [noteSmartPasteText, setNoteSmartPasteText] = useState('');
  const [isNoteAiParsing, setIsNoteAiParsing] = useState(false);

  const toggleStepCompleted = (recipeId: string, stepIdx: number) => {
    setCompletedSteps(prev => {
      const current = prev[recipeId] || [];
      const next = current.includes(stepIdx)
        ? current.filter(i => i !== stepIdx)
        : [...current, stepIdx];
      return { ...prev, [recipeId]: next };
    });
  };

  const resetProgress = (recipeId: string) => {
    setCompletedSteps(prev => {
      const next = { ...prev };
      delete next[recipeId];
      return next;
    });
  };

  const [confirmConfig, setConfirmConfig] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    onConfirm: () => void;
  } | null>(null);

  const triggerConfirm = (onConfirm: () => void, title = "確認刪除？", message = "妳確定要移除這個項目嗎？此操作無法復原。", confirmLabel = "確定刪除") => {
    setConfirmConfig({ isOpen: true, title, message, onConfirm, confirmLabel });
  };

  const [toast, setToast] = useState<{ show: boolean; message: string }>({ show: false, message: '' });
  const showToast = (message: string) => {
    setToast({ show: true, message });
  };

  const backupInputRef = useRef<HTMLInputElement>(null);
  const recipeImageInputRef = useRef<HTMLInputElement>(null);

  const [formRecipe, setFormRecipe] = useState<Partial<Recipe>>({
    title: '', master: '', sourceName: '', sourceUrl: '', sourceLinks: [], onlineCourse: '', sourcePage: '', sourceNote: '', moldName: '', doughWeight: '', crustWeight: '', oilPasteWeight: '', fillingWeight: '', quantity: 1, shelfLife: '', totalDuration: '',
    sourceDate: '', recordDate: getTodayString(),
    fermentationStages: [], bakingStages: [], description: '',
    ingredients: [{ name: '', amount: '', unit: 'g', isFlour: true }],
    mainSectionName: '主麵團', liquidStarterName: '液種 / 老麵', liquidStarterIngredients: [], fillingSectionName: '內餡', fillingIngredients: [], decorationSectionName: '裝飾', decorationIngredients: [], customSectionName: '其他區塊', customSectionIngredients: [], sectionsOrder: [...DEFAULT_SECTIONS_ORDER],
    instructions: [''], category: '麵包', imageUrl: '', isBakingRecipe: true, isTried: true, tags: [], notes: '', executionLogs: []
  });

  const [newCatName, setNewCatName] = useState('');
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editingCatValue, setEditingCatValue] = useState('');
  const [lastUsedUnit, setLastUsedUnit] = useState('g');
  const [showJumpBtn, setShowJumpBtn] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [isComposing, setIsComposing] = useState(false);

  // AI 預覽彈窗狀態
  const [aiPreviewData, setAiPreviewData] = useState<Partial<Recipe>[] | null>(null);

  useEffect(() => {
    const handleScroll = () => {
      const scrollY = window.scrollY;
      const windowHeight = window.innerHeight;
      const documentHeight = document.documentElement.scrollHeight;
      
      let shouldShow = false;
      if (view === AppView.LIST) {
        shouldShow = scrollY > 300;
      } else if (view === AppView.DETAIL) {
        shouldShow = scrollY > 600;
      } else if (view === AppView.CREATE || view === AppView.EDIT) {
        shouldShow = scrollY > 400;
      } else if (view === AppView.MANAGE_CATEGORIES) {
        shouldShow = scrollY > 200 || (documentHeight > windowHeight + 200);
      }
      
      setShowJumpBtn(shouldShow);
      // Determine if we are near the bottom (within 150px or 10% of the page)
      const threshold = Math.min(200, documentHeight * 0.1);
      setIsAtBottom(scrollY + windowHeight >= documentHeight - threshold);
    };
    
    handleScroll();
    window.addEventListener('scroll', handleScroll);
    window.addEventListener('resize', handleScroll);
    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleScroll);
    };
  }, [view, recipes.length, categories.length, knowledge.length, resources.length]);

  const extractHashtags = (text: any): string[] => {
    const safeText = String(text || '');
    const hashRegex = /#([\w\u4e00-\u9fa5]+)/g;
    const matches = safeText.match(hashRegex);
    return matches ? matches.map(m => m.slice(1)) : [];
  };

  const allTags = useMemo(() => {
    const tagsFromFields = recipes.flatMap(r => r.tags || []);
    const tagsFromTitles = recipes.flatMap(r => extractHashtags(r.title));
    const tagsFromNotes = recipes.flatMap(r => extractHashtags(r.notes || ''));
    const tagsFromSteps = recipes.flatMap(r => (r.instructions || []).flatMap(s => extractHashtags(s)));
    return [...new Set([...tagsFromFields, ...tagsFromTitles, ...tagsFromNotes, ...tagsFromSteps])];
  }, [recipes]);

  const hotTags = useMemo(() => {
    return allTags.slice(0, 8);
  }, [allTags]);

  const filteredRecipes = useMemo(() => {
    const query = debouncedSearchQuery.toLowerCase().trim();
    const isHashtagSearch = query.startsWith('#');
    const tagToSearch = isHashtagSearch ? query.slice(1) : '';

    return recipes.filter(r => {
      // Hashtag matching logic
      if (isHashtagSearch && tagToSearch) {
        const recipeTags = [
          ...(r.tags || []),
          ...extractHashtags(r.title),
          ...extractHashtags(r.notes || ''),
          ...(r.instructions || []).flatMap(s => extractHashtags(s))
        ].map(t => t.toLowerCase());
        
        return recipeTags.includes(tagToSearch);
      }

      const matchSearch = !query || (
        (typeof r.title === 'string' && r.title.toLowerCase().includes(query)) || 
        (typeof r.master === 'string' && r.master.toLowerCase().includes(query)) ||
        // 全文檢索材料
        (r.ingredients || []).some(i => typeof i.name === 'string' && i.name.toLowerCase().includes(query)) ||
        (r.liquidStarterIngredients || []).some(i => typeof i.name === 'string' && i.name.toLowerCase().includes(query)) ||
        (r.fillingIngredients || []).some(i => typeof i.name === 'string' && i.name.toLowerCase().includes(query)) ||
        (r.decorationIngredients || []).some(i => typeof i.name === 'string' && i.name.toLowerCase().includes(query)) ||
        (r.customSectionIngredients || []).some(i => typeof i.name === 'string' && i.name.toLowerCase().includes(query)) ||
        // 全文檢索步驟
        (r.instructions || []).some(step => typeof step === 'string' && step.toLowerCase().includes(query)) ||
        // 全文檢索備註與介紹
        (typeof r.description === 'string' && r.description.toLowerCase().includes(query)) ||
        (typeof r.notes === 'string' && r.notes.toLowerCase().includes(query))
      );
      
      const matchCategory = 
        activeCategory === '全部' ? true :
        activeCategory === '⏳ 待嘗試' ? r.isTried :
        activeCategory === NO_PHOTO_FILTER ? !String(r.imageUrl || '').trim() :
        r.category === activeCategory;

      const matchSubCategory = 
        !activeSubCategory || r.subcategory === activeSubCategory;

      return matchSearch && matchCategory && matchSubCategory;
    }).sort((a, b) => {
      let comparison = 0;
      if (sortBy === 'createdAt') {
        comparison = (a.createdAt || 0) - (b.createdAt || 0);
      } else if (sortBy === 'updatedAt') {
        const timeA = a.updatedAt || a.createdAt || 0;
        const timeB = b.updatedAt || b.createdAt || 0;
        comparison = timeA - timeB;
      } else if (sortBy === 'category') {
        comparison = (a.category || '').localeCompare(b.category || '');
      } else if (sortBy === 'title') {
        comparison = (a.title || '').localeCompare(b.title || '');
      }
      return sortOrder === 'desc' ? -comparison : comparison;
    });
  }, [recipes, debouncedSearchQuery, activeCategory, activeSubCategory, sortBy, sortOrder]);

  const scalingRecipe = useMemo(() => recipes.find(r => r.id === scalingRecipeId), [recipes, scalingRecipeId]);

  const filteredKnowledge = useMemo(() => {
    const q = knowledgeSearchQuery.trim().toLowerCase();
    if (!q) return knowledge;
    return knowledge.filter(kn => 
      (typeof kn.title === 'string' && kn.title.toLowerCase().includes(q)) ||
      (typeof kn.content === 'string' && kn.content.toLowerCase().includes(q)) ||
      (typeof kn.master === 'string' && kn.master.toLowerCase().includes(q))
    );
  }, [knowledge, knowledgeSearchQuery]);
  
  // Volume calculation helper
  const getVolume = (mold: { type: 'circular' | 'rectangular', diameter: number, height: number, length: number, width: number }) => {
    if (mold.type === 'circular') {
      const r = mold.diameter / 2;
      return Math.PI * Math.pow(r, 2) * (mold.height || 1);
    }
    return mold.length * mold.width * (mold.height || 1);
  };

  // Mold volume calculation
  const calculatedMoldFactor = useMemo(() => {
    const vSource = getVolume(sourceMold);
    const vTarget = getVolume(targetMold);
    if (vSource <= 0 || vTarget <= 0) return 1;
    return vTarget / vSource;
  }, [sourceMold, targetMold]);

  const scalingFactor = useMemo(() => {
    if (!scalingRecipe || !scalingRecipe.quantity) return 1;
    const qtyRatio = targetQuantity / scalingRecipe.quantity;
    return qtyRatio * calculatedMoldFactor;
  }, [scalingRecipe, targetQuantity, calculatedMoldFactor]);

  const handleReverseScale = (sectionKey: string, index: number, newAmount: number) => {
    if (!scalingRecipe) return;
    
    let originalIngredients: Ingredient[] = [];
    if (sectionKey === 'ingredients') originalIngredients = scalingRecipe.ingredients;
    else if (sectionKey === 'liquidStarterIngredients') originalIngredients = scalingRecipe.liquidStarterIngredients || [];
    else if (sectionKey === 'fillingIngredients') originalIngredients = scalingRecipe.fillingIngredients || [];
    else if (sectionKey === 'decorationIngredients') originalIngredients = scalingRecipe.decorationIngredients || [];
    else if (sectionKey === 'customSectionIngredients') originalIngredients = scalingRecipe.customSectionIngredients || [];

    const originalIng = originalIngredients[index];
    if (!originalIng) return;

    const originalAmt = typeof originalIng.amount === 'number' ? originalIng.amount : parseFloat(originalIng.amount as string) || 0;
    if (originalAmt <= 0) return;

    const requiredScalingFactor = newAmount / originalAmt;
    const newTargetQuantity = (requiredScalingFactor / calculatedMoldFactor) * (scalingRecipe.quantity || 1);
    
    setTargetQuantity(newTargetQuantity);
    setReverseScalingBase({ sectionKey, index });
  };

  const handleApplyMoldPreset = (mold: 'source' | 'target', presetName: string) => {
    const preset = MOLD_PRESETS.find(p => p.name === presetName);
    if (!preset || preset.type === 'none') return;

    const updateFn = mold === 'source' ? setSourceMold : setTargetMold;
    if (preset.type === 'circular') {
      updateFn({ type: 'circular', diameter: preset.diameter || 0, height: preset.height || 0, length: 0, width: 0 });
    } else if (preset.type === 'rectangular') {
      updateFn({ type: 'rectangular', diameter: 0, height: preset.height || 0, length: preset.length || 0, width: preset.width || 0 });
    }
  };

  const compressImage = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = (event) => {
        const img = new Image();
        img.src = event.target?.result as string;
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;
          const maxDimension = 800;

          if (width > height) {
            if (width > maxDimension) {
              height *= maxDimension / width;
              width = maxDimension;
            }
          } else {
            if (height > maxDimension) {
              width *= maxDimension / height;
              height = maxDimension;
            }
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Canvas context not found'));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const compressedBase64 = canvas.toDataURL('image/jpeg', 0.7);
          resolve(compressedBase64);
        };
        img.onerror = (err) => reject(err);
      };
      reader.onerror = (err) => reject(err);
    });
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImage(file);
      setFormRecipe(prev => ({ ...prev, imageUrl: compressed }));
    } catch (err) {
      console.error('Image compression failed', err);
    }
  };

  // 列印／存 PDF 時，用食譜名稱當檔名和 PDF 標題（瀏覽器會拿網頁標題來用）
  const printWithTitle = (title: string) => {
    const original = document.title;
    const safe = (title || '').replace(/[\\/:*?"<>|]/g, ' ').trim();
    if (safe) document.title = safe;
    const restore = () => {
      document.title = original;
      window.removeEventListener('afterprint', restore);
    };
    window.addEventListener('afterprint', restore);
    window.print();
    // 有些瀏覽器不會觸發 afterprint，保險起見稍後也還原
    setTimeout(restore, 5000);
  };

  // 作品照片：從剪貼簿貼上（例如在 FB 按「複製圖片」後貼過來）
  const setCoverFromFile = async (file: File | Blob) => {
    try {
      const compressed = await compressImage(file as File);
      setFormRecipe(prev => ({ ...prev, imageUrl: compressed }));
      showToast('照片已貼上');
    } catch (err) {
      console.error('Cover paste failed', err);
      showToast('照片貼上失敗，請改用上傳');
    }
  };

  const handleCoverPaste = async (e: React.ClipboardEvent) => {
    const item = (Array.from(e.clipboardData.items || []) as DataTransferItem[]).find(it => it.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    await setCoverFromFile(file);
  };

  const handleCoverPasteButton = async () => {
    try {
      const clip: any = (navigator as any).clipboard;
      if (!clip?.read) throw new Error('unsupported');
      const items = await clip.read();
      for (const item of items) {
        const type = (item.types as string[]).find(t => t.startsWith('image/'));
        if (type) {
          await setCoverFromFile(await item.getType(type));
          return;
        }
      }
      showToast('剪貼簿裡沒有圖片，請先在 FB 對圖片按「複製圖片」');
    } catch (err) {
      console.error('Clipboard read failed', err);
      showToast('瀏覽器不讓讀取剪貼簿，請點一下照片框後按 Ctrl＋V 貼上');
    }
  };

  const handleLogPhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImage(file);
      setNewLog(prev => ({ ...prev, photoUrl: compressed }));
    } catch (err) {
      console.error('Log photo compression failed', err);
    }
  };

  const addTag = (val: string) => {
    const cleanTag = val.trim().replace(/[，,]/g, '');
    if (!cleanTag) return;
    setFormRecipe(prev => ({
      ...prev,
      tags: Array.from(new Set([...(prev.tags || []), cleanTag]))
    }));
    setTagInput('');
  };

  const handleTagsInputChange = (val: string) => {
    setTagInput(val);
    if (!isComposing && (val.endsWith(',') || val.endsWith('，'))) {
      addTag(val);
    }
  };

  const proceedWithAIParse = async () => {
    setIsAiParsing(true);

    try {
      // 由後端呼叫 Gemini（金鑰在後端，會自動重試），並在成功後記錄次數
      const images = pasteImages.map(img => ({
        mimeType: 'image/jpeg',
        data: img.dataUrl.split(',')[1] || ''
      }));
      const response = await aiGenerateCall({ kind: 'recipe', text: smartPasteText, images });
      const data = response.data as any;
      if (data?.aiUsage) setAiUsage(data.aiUsage);

      const parsed = data?.result || {};
      const recipesFound = (parsed.recipes || []).filter((r: any) => 
        (r.ingredients?.length || 0) > 0 || 
        (r.liquidStarterIngredients?.length || 0) > 0 ||
        (r.fillingIngredients?.length || 0) > 0 ||
        (r.decorationIngredients?.length || 0) > 0 ||
        (r.customSectionIngredients?.length || 0) > 0
      );

      if (recipesFound.length === 0) {
        console.warn('[AI] No recipes identified. Results:', parsed);
        showToast("未能識別出有效食譜，請確認內容是否包含材料量 (如 100g)");
        return false;
      }

      console.log('[AI] Parsing Success');
      // 照片裡如果有成品照，裁切下來當食譜封面
      const sourceImages = pasteImages.map(img => img.dataUrl);
      for (const r of recipesFound) {
        const photo = r.productPhoto;
        delete r.productPhoto;
        if (!photo || sourceImages.length === 0) continue;
        // AI 判斷框到的是文字卡片或背景，就不要拿來當封面
        if (photo.containsText === true || photo.isRealFoodPhoto === false) continue;
        const source = sourceImages[Number(photo.imageIndex)] ?? (sourceImages.length === 1 ? sourceImages[0] : undefined);
        if (!source) continue;
        try {
          const cover = await cropImageByBox(source, photo.box);
          if (cover) r.imageUrl = cover;
        } catch (cropErr) {
          console.warn('[AI] Product photo crop failed', cropErr);
        }
      }
      setPasteImages([]);
      if (recipesFound.length === 1) {
        applyParsedRecipe(recipesFound[0]);
      } else {
        setAiPreviewData(recipesFound);
      }
      return true;
    } catch (err: any) {
      console.error('[AI] Parsing Failed:', err);
      handleAiError(err, "AI 解析失敗，請稍後再試");
      return false;
    } finally {
      setIsAiParsing(false);
    }
  };

  // 統一處理 AI 錯誤訊息
  const handleAiError = (err: any, fallback: string) => {
    const code = String(err?.code || '');
    const message = String(err?.message || '');
    if (code.endsWith('resource-exhausted')) {
      if (isPremiumUser) {
        showToast(message || "本月 AI 次數已達上限");
      } else {
        triggerUpgradePrompt(true, message || "AI 次數已達上限，升級 Premium 可解鎖更多次數！");
      }
    } else if (code.endsWith('unauthenticated')) {
      showToast("請先登入才能使用 AI 功能");
    } else if (code.endsWith('not-found')) {
      showToast("找不到 AI 服務，請確認後端已部署");
    } else if (code.endsWith('deadline-exceeded')) {
      showToast("AI 回應太慢，請稍後再試");
    } else if (message && message !== 'internal' && /[一-鿿]/.test(message)) {
      // 後端回傳的中文錯誤訊息直接顯示
      showToast(message);
    } else {
      // 附上錯誤代碼，方便查是哪裡出問題
      const shortCode = code.replace(/^functions\//, '') || 'unknown';
      const detail = message && message.toLowerCase() !== shortCode.toLowerCase() ? ` / ${message.slice(0, 60)}` : '';
      showToast(`${fallback}（代碼：${shortCode}${detail}）`);
    }
  };

  const parseAiQaResponse = (text: string) => {
    const referenceRegex = /\[(食譜|筆記)\|([^|\]]+)\|([^\]]+)\]/g;
    const refs: { type: '食譜' | '筆記'; id: string; title: string }[] = [];
    let match;
    while ((match = referenceRegex.exec(text)) !== null) {
      refs.push({
        type: match[1] as '食譜' | '筆記',
        id: match[2].trim(),
        title: match[3].trim()
      });
    }

    // 也支援提取內文中的來源標記，例如 [來源: 標題](source:recipe:ID)
    const inTextRegex = /\[(?:來源[:：]?\s*)?([^\]]+)\]\((?:source:(recipe|note):|source:|#(?:recipe|note)-|#)?([^)]+)\)/g;
    let inTextMatch;
    while ((inTextMatch = inTextRegex.exec(text)) !== null) {
      const rawTitle = inTextMatch[1].trim();
      const rawType = inTextMatch[2];
      const rawId = inTextMatch[3].trim();

      if (rawId.startsWith('http://') || rawId.startsWith('https://')) continue;

      const type: '食譜' | '筆記' = (rawType === 'recipe' || rawId.startsWith('rec') || recipes.some(r => r.id === rawId)) ? '食譜' : '筆記';

      if (!refs.some(r => r.id === rawId)) {
        refs.push({
          type,
          id: rawId,
          title: rawTitle
        });
      }
    }

    const cleanText = text.replace(/References:[\s\S]*$/i, '').trim();
    return { cleanText, refs };
  };

  const handleAiAsk = async () => {
    const q = searchQuery.trim();
    if (!q) return;

    if (isPremiumUser && !isAdmin && aiQaUsage.date === getTodayString() && aiQaUsage.count >= AI_LIMITS.premiumDailyQa) {
      showToast(`今天的 AI 問答次數已達上限 (${AI_LIMITS.premiumDailyQa}次)，明天會自動重置`);
      return;
    }
    if (!isPremiumUser) {
      if (aiQaUsage.week === getThisWeekString() && (aiQaUsage.weekCount || 0) >= AI_LIMITS.freeWeeklyQa) {
        triggerUpgradePrompt(true, `免費版每週可以使用 ${AI_LIMITS.freeWeeklyQa} 次 AI 問答，本週已用完。升級 Premium 每天可以問 ${AI_LIMITS.premiumDailyQa} 次！`);
        return;
      }
    }

    setAiQaLoading(true);
    setAiQaResult(null);

    try {
      // 只把跟問題最相關的幾份食譜／筆記完整送給 AI，其他只附標題清單，控制每次問答的費用
      const { recipesContext, notesContext } = buildAiQaContext(q, recipes, knowledge);

      // 由後端呼叫 Gemini（金鑰在後端），並在成功後記錄次數
      const response = await aiGenerateCall({ kind: 'qa', question: q, recipesContext, notesContext });
      const data = response.data as any;
      const replyText = String(data?.text || '');

      const { cleanText, refs } = parseAiQaResponse(replyText);

      setAiQaResult({
        answer: cleanText,
        references: refs
      });

      if (data?.aiQaUsage) setAiQaUsage(data.aiQaUsage);

    } catch (error) {
      console.error("AI QA Error:", error);
      handleAiError(error, "AI 智慧問答失敗，請稍後再試");
    } finally {
      setAiQaLoading(false);
    }
  };

  const toggleNoteExpand = (id: string) => {
    setExpandedNoteIds(prev => ({
      ...prev,
      [id]: !prev[id]
    }));
  };

  const handleJumpToReference = (ref: { type: '食譜' | '筆記'; id: string }) => {
    const cleanId = String(ref.id || '').replace(/^note-/, '').replace(/^recipe-/, '');
    if (ref.type === '食譜') {
      const found = recipes.find(r => r.id === cleanId || r.id === ref.id);
      if (found) {
        setSelectedRecipe(found);
        setView(AppView.DETAIL);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        showToast("找不到該食譜");
      }
    } else if (ref.type === '筆記') {
      setView(AppView.COLLECTION);
      setExpandedNoteIds(prev => ({ ...prev, [cleanId]: true, [ref.id]: true }));
      setTimeout(() => {
        const noteElement = document.getElementById(`note-${cleanId}`) || document.getElementById(`note-${ref.id}`);
        if (noteElement) {
          noteElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
          noteElement.classList.add('ring-2', 'ring-orange-400');
          setTimeout(() => {
            noteElement.classList.remove('ring-2', 'ring-orange-400');
          }, 3000);
        } else {
          showToast("找不到該筆記");
        }
      }, 300);
    }
  };

  const handleCitationClick = (sourceId: string, sourceType?: string) => {
    let cleanId = String(sourceId || '').trim();
    if (cleanId.startsWith('#')) cleanId = cleanId.slice(1);
    
    let determinedType = sourceType;
    if (!determinedType) {
      if (cleanId.startsWith('recipe-') || cleanId.startsWith('rec-')) {
        determinedType = 'recipe';
        cleanId = cleanId.replace(/^recipe-/, '');
      } else if (cleanId.startsWith('note-') || cleanId.startsWith('kn-')) {
        determinedType = 'note';
        cleanId = cleanId.replace(/^note-/, '');
      }
    }

    // 1. 優先嘗試平滑滾動並高亮底部對應的「參考來源」卡片
    const unPrefixed = cleanId.replace(/^(note-|recipe-|kn-|rec-)/, '');
    const refButton = (
      document.getElementById(`ai-ref-card-${cleanId}`) ||
      document.getElementById(`ai-ref-card-rec-${unPrefixed}`) ||
      document.getElementById(`ai-ref-card-kn-${unPrefixed}`) ||
      document.querySelector(`[data-ref-id="${cleanId}"]`) ||
      document.querySelector(`[data-ref-id$="${unPrefixed}"]`)
    ) as HTMLElement | null;

    if (refButton) {
      // 若該卡片已被高亮（代表使用者連續點擊），直接觸發跳轉開啟
      if (refButton.classList.contains('ring-4')) {
        refButton.click();
        return;
      }

      refButton.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      refButton.classList.add('ring-4', 'ring-orange-400', 'bg-orange-100', 'scale-105');
      setTimeout(() => {
        refButton.classList.remove('ring-4', 'ring-orange-400', 'bg-orange-100', 'scale-105');
      }, 2500);
      return;
    }

    // 2. 若底部無對應卡片，直接開啟該筆食譜或筆記
    if (determinedType === 'recipe' || determinedType === '食譜') {
      handleJumpToReference({ type: '食譜', id: cleanId });
      return;
    }

    if (determinedType === 'note' || determinedType === '筆記') {
      handleJumpToReference({ type: '筆記', id: cleanId });
      return;
    }

    // 自動搜尋比對
    const foundRecipe = recipes.find(r => r.id === cleanId || r.id === `rec-${cleanId}`);
    if (foundRecipe) {
      handleJumpToReference({ type: '食譜', id: foundRecipe.id });
      return;
    }

    const foundNote = knowledge.find(k => k.id === cleanId || k.id === `kn-${cleanId}`);
    if (foundNote) {
      handleJumpToReference({ type: '筆記', id: foundNote.id });
      return;
    }

    const stripped = cleanId.replace(/^(note-|kn-|recipe-|rec-)/, '');
    const fallbackRecipe = recipes.find(r => r.id.includes(stripped));
    if (fallbackRecipe) {
      handleJumpToReference({ type: '食譜', id: fallbackRecipe.id });
      return;
    }

    const fallbackNote = knowledge.find(k => k.id.includes(stripped));
    if (fallbackNote) {
      handleJumpToReference({ type: '筆記', id: fallbackNote.id });
      return;
    }

    showToast("找不到該參考來源");
  };

  const fetchAdminData = async () => {
    if (!isAdmin) return;
    setAdminLoading(true);
    try {
      const q = collection(db, 'userSettings');
      const snap = await getDocs(q);
      const list = snap.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      // Resolve registration date with fallback and sort users descending
      list.forEach((u: any) => {
        u.resolvedCreatedAt = u.createdAt || u.created_at || (u.trial_until ? u.trial_until - 15 * 24 * 60 * 60 * 1000 : 1781539200000);
      });
      list.sort((a: any, b: any) => b.resolvedCreatedAt - a.resolvedCreatedAt);
      setAdminUsers(list);
    } catch (e) {
      console.error("Admin fetch error:", e);
      showToast("無法載入管理後台資料");
    } finally {
      setAdminLoading(false);
    }
  };

  const handleExtendVip = async (userId: string, currentTrialUntil: number) => {
    try {
      const adminUpdateCall = httpsCallable(functions, 'adminUpdateUserVip');
      await adminUpdateCall({ targetUserId: userId, action: 'extend_vip', customDays: 30 });
      showToast("成功延長 VIP 30 天！");
      fetchAdminData();
    } catch (e: any) {
      console.error(e);
      showToast("操作失敗: " + (e.message || '權限不足'));
    }
  };

  const handleSetPermanentVip = async (userId: string) => {
    try {
      const adminUpdateCall = httpsCallable(functions, 'adminUpdateUserVip');
      await adminUpdateCall({ targetUserId: userId, action: 'set_permanent_vip' });
      showToast("已設定為永久 VIP！");
      fetchAdminData();
    } catch (e: any) {
      console.error(e);
      showToast("操作失敗: " + (e.message || '權限不足'));
    }
  };

  const handleResetToFree = async (userId: string) => {
    try {
      const adminUpdateCall = httpsCallable(functions, 'adminUpdateUserVip');
      await adminUpdateCall({ targetUserId: userId, action: 'reset_to_free' });
      showToast("已重設為一般免費戶");
      fetchAdminData();
    } catch (e: any) {
      console.error(e);
      showToast("操作失敗: " + (e.message || '權限不足'));
    }
  };

  useEffect(() => {
    if (view === AppView.ADMIN && isAdmin) {
      fetchAdminData();
    }
  }, [view, isAdmin]);

  const handleNoteSmartPaste = async () => {
    if (!noteSmartPasteText.trim()) return;
    
    // AI 解析次數限制判斷 (非 Premium 用戶每月上限 10 次；後端也會再檢查一次)
    if (!isPremiumUser) {
      const thisMonth = getThisMonthString();
      if (aiUsage.date === thisMonth && aiUsage.count >= 10) {
        triggerUpgradePrompt(true, `每月 AI 解析次數已達上限 (${AI_LIMITS.freeMonthlyParse}次)，升級 Premium 每月可以解析 ${AI_LIMITS.premiumMonthlyParse} 次！`);
        return;
      }
    }
    
    setIsNoteAiParsing(true);
    
    try {
      // 由後端呼叫 Gemini（金鑰在後端），並在成功後記錄次數
      const response = await aiGenerateCall({ kind: 'note', text: noteSmartPasteText });
      const data = response.data as any;
      if (data?.aiUsage) setAiUsage(data.aiUsage);

      const parsed = data?.result;
      if (parsed) {
        let cleanContent = (parsed.content || '').replace(/\\n/g, '\n');
        // Clean any hallucinatory ### or ** tags if present
        cleanContent = cleanContent
          .replace(/^###\s*/gm, '')
          .replace(/\*\*(.*?)\*\*/g, '$1');

        setNewNote({
          title: parsed.title || '',
          master: parsed.master || '',
          content: cleanContent
        });
        setNoteSmartPasteText('');
        showToast("✨ 心得技巧解析完成，已為您自動填入！");
      }
    } catch (error: any) {
      console.error("AI Note Parse Error:", error);
      handleAiError(error, "AI 解析失敗，請稍後再試或手動輸入");
    } finally {
      setIsNoteAiParsing(false);
    }
  };

  // 照片解析用的壓縮：保留足夠解析度讓 AI 看得清楚小字（長邊最多 2000px）
  const compressImageForAi = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const maxDimension = 2000;
        const scale = Math.min(1, maxDimension / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        URL.revokeObjectURL(url);
        if (!ctx) {
          reject(new Error('Canvas context not found'));
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Image load failed'));
      };
      img.src = url;
    });
  };

  const MAX_PASTE_IMAGES = 8;

  // 依 AI 回傳的位置 [ymin, xmin, ymax, xmax]（0~1000）裁切出成品照片，回傳壓縮後的封面圖
  const cropImageByBox = (dataUrl: string, box: unknown): Promise<string | null> => {
    return new Promise((resolve, reject) => {
      if (!Array.isArray(box) || box.length !== 4 || box.some(v => typeof v !== 'number' || !isFinite(v))) {
        resolve(null);
        return;
      }
      const [ymin, xmin, ymax, xmax] = (box as number[]).map(v => Math.min(1000, Math.max(0, v)) / 1000);
      // 太小或不合理的框就不用（避免裁到一小塊文字）
      if (xmax - xmin < 0.08 || ymax - ymin < 0.08) {
        resolve(null);
        return;
      }
      const img = new Image();
      img.onload = () => {
        const sx = Math.round(xmin * img.width);
        const sy = Math.round(ymin * img.height);
        const sw = Math.round((xmax - xmin) * img.width);
        const sh = Math.round((ymax - ymin) * img.height);
        const maxDimension = 800;
        const scale = Math.min(1, maxDimension / Math.max(sw, sh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(sw * scale));
        canvas.height = Math.max(1, Math.round(sh * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context not found'));
          return;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => reject(new Error('Image load failed'));
      img.src = dataUrl;
    });
  };

  // PDF 講義：用 pdf.js 把每一頁轉成圖片，再走跟照片一樣的解析流程
  // （pdf.js 只在使用者選 PDF 時才從 CDN 載入，不影響 App 平常的載入速度）
  const PDFJS_VERSION = '4.10.38';
  const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build`;
  const pdfjsRef = useRef<any>(null);

  const loadPdfJs = async () => {
    if (pdfjsRef.current) return pdfjsRef.current;
    const lib: any = await import(/* @vite-ignore */ `${PDFJS_BASE}/pdf.min.mjs`);
    lib.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/pdf.worker.min.mjs`;
    pdfjsRef.current = lib;
    return lib;
  };

  const renderPdfToImages = async (file: File, maxPages: number): Promise<{ pages: string[]; totalPages: number }> => {
    const pdfjs = await loadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await pdfjs.getDocument({ data }).promise;
    const pages: string[] = [];
    const count = Math.min(pdf.numPages, maxPages);
    for (let i = 1; i <= count; i++) {
      const page = await pdf.getPage(i);
      const base = page.getViewport({ scale: 1 });
      // 長邊約 2000px，小字也看得清楚
      const scale = Math.min(4, 2000 / Math.max(base.width, base.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas context not found');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      pages.push(canvas.toDataURL('image/jpeg', 0.82));
      page.cleanup();
    }
    const totalPages = pdf.numPages;
    await pdf.destroy();
    return { pages, totalPages };
  };

  const isPdfFile = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

  const handlePasteImagesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = Array.from(e.target.files || []) as File[];
    e.target.value = '';
    await addPasteFiles(files);
  };

  // 從資料夾拖曳檔案到 AI 解析框
  const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files');
  const handlePasteDragEnter = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    pasteDragDepth.current += 1;
    setIsPasteDragOver(true);
  };
  const handlePasteDragOver = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const handlePasteDragLeave = (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    pasteDragDepth.current = Math.max(0, pasteDragDepth.current - 1);
    if (pasteDragDepth.current === 0) setIsPasteDragOver(false);
  };
  const handlePasteDrop = async (e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    pasteDragDepth.current = 0;
    setIsPasteDragOver(false);
    if (isAiParsing || isPreparingImages) {
      showToast('正在處理中，請稍候再拖曳檔案');
      return;
    }
    const all = Array.from(e.dataTransfer.files || []) as File[];
    const ok = all.filter(f => f.type.startsWith('image/') || isPdfFile(f));
    if (all.length > 0 && ok.length < all.length) showToast('只能上傳照片或 PDF，其他檔案已略過');
    await addPasteFiles(ok);
  };

  const addPasteFiles = async (rawFiles: File[]) => {
    const files = rawFiles.filter(f => f.type.startsWith('image/') || isPdfFile(f));
    if (files.length === 0) return;

    let room = MAX_PASTE_IMAGES - pasteImages.length;
    if (room <= 0) {
      showToast(`一次最多 ${MAX_PASTE_IMAGES} 張照片／頁`);
      return;
    }

    setIsPreparingImages(true);
    try {
      const added: { id: string; dataUrl: string }[] = [];
      const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let skipped = false;
      for (const file of files) {
        if (room <= 0) { skipped = true; break; }
        try {
          if (isPdfFile(file)) {
            const { pages, totalPages } = await renderPdfToImages(file, room);
            pages.forEach(dataUrl => added.push({ id: newId(), dataUrl }));
            room -= pages.length;
            if (totalPages > pages.length) {
              showToast(`「${file.name}」有 ${totalPages} 頁，只加入前 ${pages.length} 頁（上限 ${MAX_PASTE_IMAGES} 頁）`);
            }
          } else {
            const dataUrl = await compressImageForAi(file);
            added.push({ id: newId(), dataUrl });
            room -= 1;
          }
        } catch (err: any) {
          console.error('File preparation failed', err);
          if (isPdfFile(file)) {
            showToast(err?.name === 'PasswordException' ? `「${file.name}」有密碼保護，無法讀取` : `「${file.name}」無法讀取，請確認網路連線後再試`);
          } else {
            showToast('有照片無法讀取，請換一張試試');
          }
        }
      }
      if (skipped) showToast(`一次最多 ${MAX_PASTE_IMAGES} 張照片／頁，多的已略過`);
      setPasteImages(prev => [...prev, ...added]);
    } finally {
      setIsPreparingImages(false);
    }
  };

  const removePasteImage = (id: string) => {
    setPasteImages(prev => prev.filter(img => img.id !== id));
  };

  const handleSmartPaste = async () => {
    if (!smartPasteText.trim() && pasteImages.length === 0) return;
    
    // AI 解析次數限制判斷 (非 Premium 用戶每月上限 10 次；後端也會再檢查一次)
    if (!isPremiumUser) {
      const thisMonth = getThisMonthString();
      if (aiUsage.date === thisMonth && aiUsage.count >= 10) {
        triggerUpgradePrompt(true, `每月 AI 解析次數已達上限 (${AI_LIMITS.freeMonthlyParse}次)，升級 Premium 每月可以解析 ${AI_LIMITS.premiumMonthlyParse} 次！`);
        return;
      }
    }
    
    // 次數由後端在解析成功後自動記錄
    await proceedWithAIParse();
  };

  const applyParsedRecipe = (parsed: Partial<Recipe>) => {
    setFormRecipe(prev => ({
      ...prev,
      ...parsed,
      category: parsed.category || prev.category,
      subcategory: parsed.subcategory || prev.subcategory || '',
      description: parsed.description || prev.description,
      notes: parsed.notes || prev.notes,
      doughWeight: parsed.doughWeight || prev.doughWeight,
      fillingWeight: parsed.fillingWeight || prev.fillingWeight,
      doughWeightName: parsed.doughWeight ? (parsed.doughWeightName || '') : (prev.doughWeightName || ''),
      fillingWeightName: parsed.fillingWeight ? (parsed.fillingWeightName || '') : (prev.fillingWeightName || ''),
      extraDoughWeights: parsed.doughWeight ? normalizeSplitWeights(parsed.extraDoughWeights) : (prev.extraDoughWeights || []),
      extraFillingWeights: parsed.fillingWeight ? normalizeSplitWeights(parsed.extraFillingWeights) : (prev.extraFillingWeights || []),
      crustWeight: parsed.crustWeight || prev.crustWeight,
      oilPasteWeight: parsed.oilPasteWeight || prev.oilPasteWeight,
      crustWeightName: parsed.crustWeight ? (parsed.crustWeightName || '') : (prev.crustWeightName || ''),
      oilPasteWeightName: parsed.oilPasteWeight ? (parsed.oilPasteWeightName || '') : (prev.oilPasteWeightName || ''),
      extraCrustWeights: parsed.crustWeight ? normalizeSplitWeights(parsed.extraCrustWeights) : (prev.extraCrustWeights || []),
      extraOilPasteWeights: parsed.oilPasteWeight ? normalizeSplitWeights(parsed.extraOilPasteWeights) : (prev.extraOilPasteWeights || []),
      ingredients: parsed.ingredients?.length ? parsed.ingredients : prev.ingredients,
      liquidStarterIngredients: parsed.liquidStarterIngredients || [],
      fillingIngredients: parsed.fillingIngredients || [],
      decorationIngredients: parsed.decorationIngredients || [],
      customSectionIngredients: parsed.customSectionIngredients || [],
      mainSectionName: parsed.mainSectionName || prev.mainSectionName,
      liquidStarterName: parsed.liquidStarterName || prev.liquidStarterName,
      fillingSectionName: parsed.fillingSectionName || prev.fillingSectionName,
      decorationSectionName: parsed.decorationSectionName || prev.decorationSectionName,
      customSectionName: parsed.customSectionName || prev.customSectionName,
      fermentationStages: mergeFermentationStages(parsed.fermentationStages || [], Array.isArray(parsed.instructions) ? parsed.instructions : (parsed.instructions ? [String(parsed.instructions)] : []), parsed.notes).stages,
      bakingStages: sanitizeBakingStages(parsed.bakingStages),
      instructions: Array.isArray(parsed.instructions) ? parsed.instructions : (parsed.instructions ? [parsed.instructions] : prev.instructions),
      tags: [...new Set([...(prev.tags || []), ...(parsed.tags || [])])],
      moldName: parsed.moldName || prev.moldName || '',
      equipment: normalizeEquipment([...(prev.equipment || []), ...(parsed.equipment || [])]),
      // 已經有封面照就保留，沒有才用 AI 從照片裁下來的成品照
      imageUrl: prev.imageUrl || parsed.imageUrl || ''
    }));
    setAiPreviewData(null);
    setSmartPasteText('');
    
    // 如果不在編輯或新增模式，自動切換到新增模式
    if (view !== AppView.CREATE && view !== AppView.EDIT) {
      setView(AppView.CREATE);
    }
    
    showToast("✨ 食譜全方位歸位完成！");
  };

  const handleMergeParsedRecipes = () => {
    if (!aiPreviewData) return;
    const merged: Partial<Recipe> = {
      title: aiPreviewData[0].title || '合併解析食譜',
      ingredients: aiPreviewData.flatMap(r => r.ingredients || []) as Ingredient[],
      liquidStarterIngredients: aiPreviewData.flatMap(r => r.liquidStarterIngredients || []) as Ingredient[],
      fillingIngredients: aiPreviewData.flatMap(r => r.fillingIngredients || []) as Ingredient[],
      decorationIngredients: aiPreviewData.flatMap(r => r.decorationIngredients || []) as Ingredient[],
      customSectionIngredients: aiPreviewData.flatMap(r => r.customSectionIngredients || []) as Ingredient[],
      fermentationStages: aiPreviewData.flatMap(r => r.fermentationStages || []) as FermentationStage[],
      bakingStages: sanitizeBakingStages(aiPreviewData.flatMap(r => r.bakingStages || [])),
      instructions: aiPreviewData.flatMap(r => r.instructions || []) as string[],
      tags: [...new Set(aiPreviewData.flatMap(r => r.tags || []) as string[])],
      notes: aiPreviewData.map(r => r.notes).filter(Boolean).join('\n---\n'),
      description: aiPreviewData.map(r => r.description).filter(Boolean).join('\n'),
      master: aiPreviewData.find(r => r.master)?.master || '',
      imageUrl: aiPreviewData.find(r => r.imageUrl)?.imageUrl || '',
      doughWeight: aiPreviewData.find(r => r.doughWeight)?.doughWeight || '',
      fillingWeight: aiPreviewData.find(r => r.fillingWeight)?.fillingWeight || '',
      doughWeightName: aiPreviewData.find(r => r.doughWeight)?.doughWeightName || '',
      fillingWeightName: aiPreviewData.find(r => r.fillingWeight)?.fillingWeightName || '',
      extraDoughWeights: aiPreviewData.find(r => r.doughWeight)?.extraDoughWeights || [],
      extraFillingWeights: aiPreviewData.find(r => r.fillingWeight)?.extraFillingWeights || [],
      moldName: aiPreviewData.find(r => r.moldName)?.moldName || '',
      equipment: normalizeEquipment(aiPreviewData.flatMap(r => r.equipment || []))
    };
    applyParsedRecipe(merged);
  };

  const handleImportAllParsedRecipes = async () => {
    if (!aiPreviewData) return;
    handleMergeParsedRecipes();
    showToast(`✨ 全方位歸位完成！`);
  };

  // Auto-save draft logic
  useEffect(() => {
    if ((view === AppView.CREATE || view === AppView.EDIT) && user && formRecipe.title) {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = setTimeout(async () => {
        if (accountDeletingRef.current) return;
        try {
          await setDoc(doc(db, 'drafts', user.uid), {
            ...formRecipe,
            savedAt: Date.now()
          });
          console.log("Draft auto-saved");
        } catch (e) {
          console.warn("Draft auto-save failed");
        }
      }, 5000); // 5 seconds debounce
    }
    return () => {
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    };
  }, [formRecipe, view, user]);

  const restoreDraft = async () => {
    if (!user) return;
    try {
      const draftDoc = await getDoc(doc(db, 'drafts', user.uid));
      if (draftDoc.exists()) {
        const draftData = draftDoc.data() as Recipe;
        setFormRecipe(draftData);
        showToast("✅ 已還原最新草稿");
      } else {
        showToast("尚未發現可還原的草稿");
      }
    } catch (e) {
      showToast("讀取草稿失敗");
    }
  };

  const currentOrder = formRecipe.sectionsOrder || DEFAULT_SECTIONS_ORDER;

  const handleUpdateIngredient = (fieldKey: keyof Recipe, index: number, field: keyof Ingredient, val: any) => {
    setFormRecipe(prev => {
      const list = [...(prev[fieldKey] as Ingredient[] || [])];
      list[index] = { ...list[index], [field]: val };
      return { ...prev, [fieldKey]: list };
    });
  };

  const handleUpdateFermentationStage = (index: number, field: keyof FermentationStage, val: any) => {
    setFormRecipe(prev => {
      const stages = [...(prev.fermentationStages || [])];
      stages[index] = { ...stages[index], [field]: val };
      return { ...prev, fermentationStages: stages };
    });
  };

  const handleUpdateBakingStage = (index: number, field: keyof BakingStage, val: any) => {
    setFormRecipe(prev => {
      const stages = [...(prev.bakingStages || [])];
      stages[index] = { ...stages[index], [field]: val };
      return { ...prev, bakingStages: stages };
    });
  };

  const moveIngredient = (fieldKey: keyof Recipe, index: number, direction: 'up' | 'down') => {
    setFormRecipe(prev => {
      const list = [...(prev[fieldKey] as Ingredient[] || [])];
      if (direction === 'up' && index > 0) [list[index], list[index-1]] = [list[index-1], list[index]];
      else if (direction === 'down' && index < list.length - 1) [list[index], list[index+1]] = [list[index+1], list[index]];
      return { ...prev, [fieldKey]: list };
    });
  };

  const moveSection = (index: number, direction: 'up' | 'down') => {
    setFormRecipe(prev => {
      const order = [...(prev.sectionsOrder || DEFAULT_SECTIONS_ORDER)];
      if (direction === 'up' && index > 0) [order[index], order[index-1]] = [order[index-1], order[index]];
      else if (direction === 'down' && index < order.length - 1) [order[index], order[index+1]] = [order[index+1], order[index]];
      return { ...prev, sectionsOrder: order };
    });
  };

  const renameCategory = async (oldName: string, newName: string) => {
    if (blockIfReadOnly()) return;
    if (!newName.trim() || oldName === newName) {
      setEditingCatId(null);
      return;
    }

    // 1. 更新本機食譜狀態
    const updatedRecipes = recipes.map(r => {
      if (r.category === oldName) {
        return { ...r, category: newName };
      }
      return r;
    });
    setRecipes(updatedRecipes);

    // 2. 更新分類列表
    const updatedCats = categories.map(c => 
      c.name === oldName ? { ...c, name: newName } : c
    );
    setCategories(updatedCats);

    // 3. 更新同步邏輯
    await syncCategoriesToCloud(updatedCats);
    
    if (user) {
      // 更新雲端食譜
      const recipesToUpdate = recipes.filter(r => r.category === oldName);
      await Promise.all(recipesToUpdate.map(async (r) => {
        try {
          await updateDoc(doc(db, 'recipes', r.id), { category: newName });
        } catch (e) {
          console.error("Renaming cloud recipe failed", e);
        }
      }));
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updatedRecipes));
    }

    setEditingCatId(null);
    showToast(`分類「${oldName}」已更新為「${newName}」並同步所有食譜`);
  };

  const handleCreateNew = () => {
    setTagInput('');
    setFormRecipe({
      title: '', master: '', sourceName: '', sourceUrl: '', onlineCourse: '', moldName: '', doughWeight: '', crustWeight: '', oilPasteWeight: '', fillingWeight: '', quantity: 1, shelfLife: '', totalDuration: '',
      sourceDate: '', recordDate: getTodayString(),
      fermentationStages: [{ name: '基本發酵', time: '', timeUnit: '分鐘', temperature: '', humidity: '' }], bakingStages: [{ name: 'STAGE 1', topHeat: '', bottomHeat: '', time: '', timeUnit: '分鐘', note: '' }], description: '',
      ingredients: [{ name: '', amount: '', unit: 'g', isFlour: true }],
      mainSectionName: '主麵團', liquidStarterName: '液種 / 老麵', liquidStarterIngredients: [], fillingSectionName: '內餡', fillingIngredients: [], decorationSectionName: '裝飾', decorationIngredients: [], customSectionName: '其他區塊', customSectionIngredients: [], sectionsOrder: [...DEFAULT_SECTIONS_ORDER],
      instructions: [''], category: categories[0]?.name || '麵包', imageUrl: '', isBakingRecipe: true, isTried: true, tags: [], notes: '', executionLogs: []
    });
    setView(AppView.CREATE);
  };

  const handleExport = () => {
    const data = { recipes, categories, knowledge, resources, exportedAt: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `烘焙靈感箱備份_${new Date().toLocaleDateString('zh-TW').replace(/\//g, '-')}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const data = JSON.parse(event.target?.result as string);
        if (data.recipes) {
          const incomingRecipes = Array.isArray(data.recipes) ? data.recipes : [];
          
          const processed = incomingRecipes.map((r: any) => ({
            ...r,
            id: String(r.id || 'rec-' + Math.random().toString(36).substr(2, 9)),
            createdAt: r.createdAt || Date.now(),
            moldName: r.moldName || '',
            doughWeight: r.doughWeight || '',
            crustWeight: r.crustWeight || '',
            oilPasteWeight: r.oilPasteWeight || '',
            fillingWeight: r.fillingWeight || '',
            quantity: r.quantity || 1,
            shelfLife: r.shelfLife || '',
            totalDuration: r.totalDuration || '',
            sourceDate: r.sourceDate || '',
            recordDate: r.recordDate || '',
            fermentationStages: Array.isArray(r.fermentationStages) 
              ? r.fermentationStages.map((s: any) => ({
                  ...s,
                  time: String(s.time || '').replace(/mins?\.?/gi, '分鐘').replace(/hrs?\.?/gi, '小時'),
                  timeUnit: s.timeUnit || '分鐘'
                }))
              : [],
            bakingStages: Array.isArray(r.bakingStages)
              ? r.bakingStages.map((s: any) => ({
                  ...s,
                  time: String(s.time || '').replace(/mins?\.?/gi, '分鐘').replace(/hrs?\.?/gi, '小時'),
                  timeUnit: s.timeUnit || '分鐘'
                }))
              : [],
            ingredients: Array.isArray(r.ingredients) ? r.ingredients : [],
            instructions: Array.isArray(r.instructions) ? r.instructions : [],
            sectionsOrder: Array.isArray(r.sectionsOrder) ? r.sectionsOrder : [...DEFAULT_SECTIONS_ORDER],
            tags: Array.isArray(r.tags) ? r.tags : [],
            notes: r.notes || '',
            executionLogs: Array.isArray(r.executionLogs) ? r.executionLogs : [],
            uid: user?.uid || null,
            author_id: user?.uid || null
          }));

          let finalImportedSet: Recipe[] = [...processed];
          if (user) {
            // Write to Firestore (Add new ones, don't delete existing)
            finalImportedSet = await Promise.all(processed.map(async (recipe: Recipe) => {
              let r = { ...recipe };
              try {
                await setDoc(doc(db, 'recipes', r.id), r);
                return r;
              } catch (error: any) {
                // If permission-denied, ID might be taken by someone else - try a new one
                const errorMsg = error?.message || String(error);
                if (error.code === 'permission-denied' || errorMsg.includes('permissions')) {
                  const newId = 'rec-' + Date.now() + Math.random().toString(36).substring(2, 7);
                  r = { ...r, id: newId };
                  try {
                    await setDoc(doc(db, 'recipes', newId), r);
                    return r;
                  } catch (e2) {
                    handleFirestoreError(e2, OperationType.WRITE, `recipes/${newId}`);
                  }
                } else {
                  handleFirestoreError(error, OperationType.WRITE, `recipes/${r.id}`);
                }
                return r;
              }
            }));
          }
          
          const processedIds = new Set(finalImportedSet.map(r => r.id));
          setRecipes(prev => {
            const filteredPrev = prev.filter(r => !processedIds.has(r.id));
            return [...finalImportedSet, ...filteredPrev];
          });
        }
        if (data.categories) {
          if (user) {
            await saveUserSettings({ categories: data.categories });
            localStorage.removeItem(CATEGORIES_KEY);
          } else {
            setCategories(data.categories);
          }
        }
        if (data.knowledge) {
          if (user) {
            await saveUserSettings({ knowledge: data.knowledge });
            localStorage.removeItem(KNOWLEDGE_KEY);
          } else {
            setKnowledge(data.knowledge);
          }
        }
        if (data.resources) {
          if (user) {
            await saveUserSettings({ resources: data.resources });
            localStorage.removeItem(RESOURCE_STORAGE_KEY);
          } else {
            setResources(data.resources);
          }
        }
        showToast('匯入成功！雲端資料已同步。');
        // Reset file input
        if (backupInputRef.current) backupInputRef.current.value = '';
      } catch (err) { 
        console.error("Import Error:", err);
        showToast('匯入失敗，請檢查檔案格式'); 
      }
    };
    reader.readAsText(file);
  };

  const handleAddLog = async () => {
    if (blockIfReadOnly()) return;
    if (!selectedRecipe || !newLog.feedback) return;
    const log: ExecutionLog = {
      id: 'log-' + Date.now(),
      date: newLog.date || getTodayString(),
      rating: newLog.rating || 5,
      feedback: newLog.feedback || '',
      photoUrl: newLog.photoUrl
    };
    const updatedRecipe: Recipe = {
      ...selectedRecipe,
      executionLogs: [log, ...(selectedRecipe.executionLogs || [])],
      updatedAt: Date.now()
    };

    if (user) {
      try {
        await setDoc(doc(db, 'recipes', updatedRecipe.id), updatedRecipe);
      } catch (error) {
        console.error("Error updating recipe log:", error);
        showToast("雲端同步失敗");
        return;
      }
    }

    setRecipes(prev => prev.map(r => r.id === selectedRecipe.id ? updatedRecipe : r));
    setSelectedRecipe(updatedRecipe);
    setNewLog({ date: getTodayString(), rating: 5, feedback: '', photoUrl: '' });
    setIsAddingLog(false);
    showToast("紀錄儲存成功！");
  };

  const handleLinkRecipe = async (recipeId: string, relatedId: string) => {
    if (blockIfReadOnly()) return;
    const targetRecipe = recipes.find(r => r.id === recipeId);
    if (!targetRecipe) return;

    const updatedRecipe: Recipe = {
      ...targetRecipe,
      relatedRecipeIds: [...(targetRecipe.relatedRecipeIds || []), relatedId],
      updatedAt: Date.now()
    };

    if (user) {
      try {
        await setDoc(doc(db, 'recipes', updatedRecipe.id), updatedRecipe);
      } catch (error) {
        console.error("Error linking recipe:", error);
        showToast("雲端同步失敗");
        return;
      }
    }

    setRecipes(prev => prev.map(r => r.id === recipeId ? updatedRecipe : r));
    if (selectedRecipe?.id === recipeId) setSelectedRecipe(updatedRecipe);
    showToast("關聯成功！");
  };

  const handleUnlinkRecipe = async (recipeId: string, relatedId: string) => {
    if (blockIfReadOnly()) return;
    const targetRecipe = recipes.find(r => r.id === recipeId);
    if (!targetRecipe) return;

    const updatedRecipe: Recipe = {
      ...targetRecipe,
      relatedRecipeIds: (targetRecipe.relatedRecipeIds || []).filter(id => id !== relatedId),
      updatedAt: Date.now()
    };

    if (user) {
      try {
        await setDoc(doc(db, 'recipes', updatedRecipe.id), updatedRecipe);
      } catch (error) {
        console.error("Error unlinking recipe:", error);
        showToast("雲端同步失敗");
        return;
      }
    }

    setRecipes(prev => prev.map(r => r.id === recipeId ? updatedRecipe : r));
    if (selectedRecipe?.id === recipeId) setSelectedRecipe(updatedRecipe);
    showToast("已取消關聯");
  };

  const handleAddNote = () => {
    if (!newNote.title || !newNote.content) return;
    setKnowledge(prev => [{ ...newNote, id: 'kn-' + Date.now(), createdAt: Date.now() }, ...prev]);
    setNewNote({ title: '', content: '', master: '', image_url: '' });
    showToast("筆記儲存成功！");
  };

  const handleSaveEditedNote = () => {
    if (!newNote.title || !newNote.content || !editingNoteId) return;
    setKnowledge(prev => prev.map(k => k.id === editingNoteId ? { ...k, title: newNote.title, master: newNote.master, content: newNote.content, image_url: newNote.image_url || '' } : k));
    setNewNote({ title: '', content: '', master: '', image_url: '' });
    setEditingNoteId(null);
    showToast("修改儲存成功！");
  };

  const handleCancelEditNote = () => {
    setNewNote({ title: '', content: '', master: '', image_url: '' });
    setEditingNoteId(null);
  };

  const handleNoteFile = async (file: File) => {
    if (!file.type.startsWith('image/')) {
      showToast("請上傳圖片檔案");
      return;
    }
    try {
      const compressed = await compressImage(file);
      setNewNote(prev => ({ ...prev, image_url: compressed }));
      showToast("圖片處理成功！");
    } catch (err) {
      console.error('Note image compression failed', err);
      showToast("圖片上傳失敗");
    }
  };

  const handleNoteImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await handleNoteFile(file);
  };

  const handleNoteDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleNoteDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await handleNoteFile(file);
    }
  };

  const handleNotePaste = async (e: React.ClipboardEvent) => {
    const file = e.clipboardData.files?.[0];
    if (file) {
      e.preventDefault();
      await handleNoteFile(file);
    }
  };

  const handleDeleteRecipe = async () => {
    if (blockIfReadOnly()) return;
    if (!selectedRecipe) return;
    const recipeIdToDelete = String(selectedRecipe.id);
    
    if (user) {
      try {
        await deleteDoc(doc(db, 'recipes', recipeIdToDelete));
      } catch (error) {
        console.error("Error deleting recipe:", error);
        showToast("雲端刪除失敗");
        return;
      }
    }
    
    // Always update local state
    const updatedRecipes = recipes.filter(r => String(r.id) !== recipeIdToDelete);
    setRecipes(updatedRecipes);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updatedRecipes));
    
    setSelectedRecipe(null);
    setSearchQuery('');
    setActiveCategory('全部');
    setView(AppView.LIST);
    showToast("食譜已刪除");
  };

  return (
    <div className="min-h-screen bg-[#FFFBF7] text-slate-900 pb-28 print:bg-white print:pb-0 print:min-h-0">
      <InstructionsModal isOpen={isInstructionsOpen} onClose={() => setIsInstructionsOpen(false)} />
      
      {/* Lightbox Modal for High-Res Image View */}
      <AnimatePresence>
        {lightboxImage && (
          <div 
            onClick={() => setLightboxImage(null)}
            className="fixed inset-0 bg-black/95 backdrop-blur-md z-[3000] flex flex-col items-center justify-center p-4 cursor-zoom-out"
          >
            <motion.div 
              initial={{ scale: 0.9, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.9, opacity: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="relative max-w-full max-h-full flex items-center justify-center cursor-default"
            >
              <img 
                src={lightboxImage} 
                alt="高清大圖" 
                className="max-w-[95vw] max-h-[90vh] object-contain rounded-2xl shadow-2xl" 
              />
              <button 
                onClick={() => setLightboxImage(null)}
                className="absolute top-[-50px] right-0 p-2 bg-white/10 hover:bg-white/20 text-white rounded-full transition-all active:scale-95 shadow-md flex items-center justify-center cursor-pointer"
                title="關閉"
              >
                <X size={24} />
              </button>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <Sidebar 
        isOpen={isSidebarOpen} 
        onClose={() => setIsSidebarOpen(false)} 
        user={user}
        onLogin={handleLogin}
        onLogout={handleLogout}
        onDeleteAccount={() => { setDeleteConfirmText(''); setIsDeleteAccountOpen(true); }}
        subscriptionStatus={subscriptionStatus}
        isAdmin={isAdmin}
        isVip={isVip}
        subTypeLabel={subTypeLabel}
        recipeCount={recipes.length}
        weeklyCount={recipeStats.weekly}
        onUpgrade={() => triggerUpgradePrompt(true)}
        onShowInstructions={() => setIsInstructionsOpen(true)}
        onShowHelp={() => setIsHelpModalOpen(true)}
        aiUsage={aiUsage}
        onNavigate={(v) => setView(v)}
      />
      
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8 print:max-w-none print:px-0 print:py-0">
        
        {/* Auth Header (Sidebar Trigger) */}
        <div className="flex flex-col gap-4 mb-6 no-print">
          <button 
            onClick={() => setIsSidebarOpen(true)}
            className="w-12 h-12 flex items-center justify-center bg-white rounded-2xl shadow-sm border border-orange-100 text-[#8B5E3C] hover:bg-orange-50 hover:shadow-md transition-all active:scale-95"
            title="開啟功能選單"
          >
            <Menu size={24} />
          </button>
          
          {view === AppView.DETAIL && (
            <button 
              onClick={() => setView(AppView.LIST)} 
              className="w-12 h-12 flex items-center justify-center bg-white rounded-2xl shadow-sm border border-orange-100 text-orange-400 hover:bg-orange-50 hover:text-orange-600 hover:shadow-md transition-all active:scale-95"
              title="回列表頁"
            >
              <div className="text-xl font-bold">←</div>
            </button>
          )}
        </div>

        {/* LIST View Header */}
        {view === AppView.LIST && isReadOnlyMember && (
          <div className="mb-4 bg-amber-50 border border-amber-200 text-amber-800 rounded-2xl px-5 py-4 text-sm font-bold flex flex-col sm:flex-row sm:items-center gap-3 print:hidden">
            <span className="flex-1">🔒 {READ_ONLY_MESSAGE}</span>
            <button onClick={() => triggerUpgradePrompt(true, READ_ONLY_MESSAGE)} className="shrink-0 px-4 py-2 bg-[#E67E22] text-white rounded-xl font-black text-sm hover:bg-orange-600 active:scale-95 transition-all whitespace-nowrap">續訂會員</button>
          </div>
        )}
        {view === AppView.LIST && (
          <header className="flex flex-col gap-6 mb-8 animate-in fade-in slide-in-from-top-4 no-print">
            {isRecipesLoading && (
              <div className="bg-orange-50/50 border border-orange-100 rounded-2xl p-4 flex items-center justify-center gap-3 animate-pulse">
                <span className="text-xl">🔄</span>
                <span className="text-sm font-black text-orange-600">正在從雲端同步您的筆記...</span>
              </div>
            )}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <img src={`${(import.meta as any).env?.BASE_URL || '/'}favicon.svg`} alt="烘焙靈感箱" className="w-12 h-12 sm:w-16 sm:h-16 rounded-2xl shadow-sm shrink-0" />
                <div>
                  <h1 className="text-3xl font-black tracking-tight text-[#E67E22] leading-tight">
                    烘焙靈感箱
                  </h1>
                      <div className="flex items-center gap-2 mt-1">
                        <p className="text-orange-300 text-xs font-medium">記錄師傅的筆記與經典配方</p>
            {user ? (
              <span className="inline-flex items-center gap-1.5 text-[14px] font-black text-emerald-500 bg-emerald-50 px-[10px] h-[28px] rounded-[50px] border border-emerald-100 shadow-sm transition-all transform hover:scale-105 active:scale-95 cursor-default shrink-0 mt-0.5">
                <Cloud size={14} strokeWidth={3} />
                <span className="leading-none whitespace-nowrap">已安全備份至雲端</span>
              </span>
            ) : (
              <button 
                onClick={() => triggerUpgradePrompt(true)}
                className="inline-flex items-center gap-1.5 text-[13px] font-black text-orange-500 bg-orange-50 px-[10px] h-[28px] rounded-[50px] border border-orange-100 hover:bg-orange-100 transition-all shadow-sm group shrink-0 mt-0.5"
              >
                <CloudOff size={14} className="group-hover:scale-110 transition-transform" />
                <span className="leading-none whitespace-nowrap">僅存在此裝置</span>
              </button>
            )}
                    </div>
                    
                    {/* 儲存空間進度條 */}
                    <div className="mt-4 max-w-[200px] no-print" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                 <button onClick={handleExport} className="flex items-center gap-2 px-4 py-2.5 bg-white border border-orange-100 rounded-full shadow-sm text-xs font-bold text-orange-600 hover:bg-orange-50 transition-all active:scale-95">
                    <span className="text-base">📤</span>
                    <span>匯出備份</span>
                 </button>
                 <button 
                  onClick={() => {
                    backupInputRef.current?.click();
                  }} 
                  className="flex items-center gap-2 px-4 py-2.5 bg-white border border-orange-100 rounded-full shadow-sm text-xs font-bold text-orange-600 hover:bg-orange-50 transition-all active:scale-95"
                 >
                    <span className="text-base">📥</span>
                    <span>匯入備份</span>
                 </button>
                 <input type="file" ref={backupInputRef} onChange={handleImport} className="hidden" accept=".json" />
              </div>
            </div>
            <div className="space-y-4">
              <div className="flex gap-2 relative">
                <div className="relative flex-1 group">
                  <input 
                    type="text" 
                    placeholder={isAiQaMode ? "輸入問題，AI 將依據你的筆記與食譜統整回答..." : "搜尋食譜標題、材料或輸入 #標籤..."} 
                    value={searchQuery || ''} 
                    onChange={(e) => setSearchQuery(e.target.value)} 
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && isAiQaMode) {
                        handleAiAsk();
                      }
                    }}
                    className="w-full pl-11 pr-12 py-3 bg-white border border-orange-100 rounded-2xl focus:ring-2 focus:ring-orange-400 outline-none shadow-sm text-sm transition-all" 
                  />
                  <span className="absolute left-4 top-3.5 text-orange-300 transition-colors group-focus-within:text-orange-500">🔍</span>
                  {searchQuery && (
                    <button 
                      onClick={() => setSearchQuery('')}
                      className="absolute right-4 top-3.5 text-slate-300 hover:text-orange-500 transition-all"
                    >
                      <X size={18} />
                    </button>
                  )}

                  {/* Hashtag Suggestion Menu */}
                  {searchQuery === '#' && (
                    <div className="absolute top-full left-0 right-0 mt-2 bg-white rounded-2xl shadow-xl border border-orange-50 z-[1100] p-4 max-h-60 overflow-y-auto animate-in fade-in slide-in-from-top-2">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-3 px-1">可用標籤</p>
                      <div className="flex flex-wrap gap-2">
                        {allTags.length > 0 ? allTags.map(tag => (
                          <button 
                            key={`suggest-${tag}`} 
                            onClick={() => setSearchQuery('#' + tag)}
                            className="px-3 py-1.5 bg-orange-50 text-orange-600 rounded-xl text-xs font-black border border-orange-100 hover:bg-orange-100 transition-all"
                          >
                            #{tag}
                          </button>
                        )) : <p className="text-xs text-slate-400 italic px-1">目前還沒有任何標籤...</p>}
                      </div>
                    </div>
                  )}
                </div>
                <button 
                  onClick={() => {
                    if (isAiQaMode && searchQuery.trim()) {
                      handleAiAsk();
                    } else {
                      setIsAiQaMode(!isAiQaMode);
                      setAiQaResult(null);
                    }
                  }} 
                  className={`px-4 py-3 rounded-2xl font-bold text-sm shadow-sm transition-all flex items-center gap-1.5 active:scale-95 shrink-0 ${
                    isAiQaMode 
                      ? 'bg-[#E67E22] text-white border border-orange-600' 
                      : 'bg-white border border-orange-100 text-orange-600 hover:bg-orange-50'
                  }`}
                >
                  {isAiQaMode ? (
                    searchQuery.trim() ? (
                      <>
                        <span>🚀</span>
                        <span>AI 發問</span>
                      </>
                    ) : (
                      <>
                        <span>🤖</span>
                        <span>關閉問答</span>
                      </>
                    )
                  ) : (
                    <>
                      <span>🤖</span>
                      <span>AI 問答</span>
                    </>
                  )}
                </button>
              </div>

              {isAiQaMode && (aiQaLoading || aiQaResult) && (
                <div className="bg-orange-50/10 border border-orange-100 rounded-3xl p-6 shadow-sm space-y-4 animate-in fade-in slide-in-from-top-4">
                  <div className="flex justify-between items-center pb-3 border-b border-orange-100">
                    <div className="flex items-center gap-2 font-black text-[#E67E22]">
                      <span>🤖</span>
                      <span>AI 知識庫智慧回答</span>
                    </div>
                    {(aiQaResult || !aiQaLoading) && (
                      <button 
                        onClick={() => {
                          setAiQaResult(null);
                          setAiQaLoading(false);
                        }} 
                        className="text-xs text-orange-400 hover:text-orange-600 font-bold"
                      >
                        關閉回答
                      </button>
                    )}
                  </div>
                  
                  {aiQaLoading ? (
                    <div className="py-8 flex flex-col items-center justify-center gap-3">
                      <div className="w-8 h-8 border-4 border-[#E67E22] border-t-transparent rounded-full animate-spin"></div>
                      <p className="text-xs text-orange-500 font-black animate-pulse">AI 正在翻閱您的所有食譜與筆記，請稍候...</p>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      <div 
                        onClick={(e) => {
                          const target = (e.target as HTMLElement).closest('[data-source-id]');
                          if (target) {
                            e.preventDefault();
                            e.stopPropagation();
                            const sourceId = target.getAttribute('data-source-id') || '';
                            const sourceType = target.getAttribute('data-source-type') || undefined;
                            if (sourceId) {
                              handleCitationClick(sourceId, sourceType);
                            }
                          }
                        }}
                        className="text-sm text-slate-700 leading-relaxed [&_h3]:text-base [&_h3]:font-black [&_h3]:text-slate-800 [&_h3]:mt-4 [&_h3]:mb-2 [&_h2]:text-lg [&_h2]:font-black [&_h2]:text-slate-900 [&_h2]:mt-5 [&_h2]:mb-2 [&_h1]:text-xl [&_h1]:font-black [&_h1]:text-slate-950 [&_h1]:mt-6 [&_h1]:mb-3 [&_ul]:list-disc [&_ul]:list-inside [&_ul]:ml-4 [&_ul]:space-y-1 [&_ul]:mb-3 [&_li]:text-slate-700 [&_li]:leading-relaxed [&_strong]:font-extrabold [&_strong]:text-slate-900 [&_p]:mb-3"
                        dangerouslySetInnerHTML={{ 
                          __html: aiQaMarked.parse(aiQaResult?.answer || '') as string
                        }} 
                      />
                      
                      {aiQaResult?.references && aiQaResult.references.length > 0 && (
                        <div className="pt-4 border-t border-orange-50 space-y-2">
                          <p className="text-xs font-black text-slate-400">參考來源：</p>
                          <div className="flex flex-wrap gap-2">
                            {aiQaResult.references.map((ref, idx) => (
                              <button
                                key={`ref-${idx}`}
                                id={`ai-ref-card-${ref.id}`}
                                data-ref-id={ref.id}
                                onClick={() => handleJumpToReference(ref)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-orange-100 hover:border-orange-200 text-[#E67E22] text-xs font-bold rounded-xl shadow-sm transition-all active:scale-95"
                              >
                                <span>{ref.type === '食譜' ? '📖' : '📝'}</span>
                                <span>{ref.title}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 熱門標籤區塊 */}
              {hotTags.length > 0 && (
                <div className="flex flex-wrap gap-3 px-1">
                  <span className="text-[12px] font-black text-slate-300 uppercase self-center tracking-widest mr-1">熱門標籤</span>
                  {hotTags.map(tag => (
                    <button 
                      key={`hot-${tag}`} 
                      onClick={() => setSearchQuery('#' + tag)}
                      className="px-5 py-2.5 bg-[#E67E22]/10 text-[18px] font-black text-[#8B5E3C] rounded-2xl hover:bg-orange-100 transition-all border border-orange-100/50 shadow-sm"
                    >
                      #{tag}
                    </button>
                  ))}
                </div>
              )}

              {searchHistory.length > 0 && searchQuery.length === 0 && (
                <div className="flex flex-wrap gap-2 px-1">
                   <span className="text-[10px] font-black text-slate-300 uppercase self-center tracking-widest mr-1">最近搜尋</span>
                   {searchHistory.map(h => (
                     <button 
                       key={h} 
                       onClick={() => setSearchQuery(h)}
                       className="px-3 py-1 bg-slate-50 text-[11px] font-bold text-slate-400 rounded-lg hover:bg-orange-50 hover:text-orange-500 transition-all border border-slate-100"
                     >
                       {h}
                     </button>
                   ))}
                </div>
              )}

              <div className="flex flex-col gap-3 pt-2 border-t border-orange-100/30">
                <div className="flex flex-col gap-3 flex-1">
                  <div className="flex items-center gap-3 overflow-x-auto no-scrollbar pb-1 flex-nowrap shrink-0 scroll-smooth touch-pan-x">
                    <span className="text-[12px] font-black text-slate-300 uppercase tracking-widest whitespace-nowrap">分類篩選</span>
                    {['⏳ 待嘗試', NO_PHOTO_FILTER, '全部', ...categories.map(c => c.name)].map(cat => (
                      <button 
                        key={cat} 
                        onClick={() => {
                          if (activeCategory !== cat) {
                            setActiveCategory(cat);
                            setActiveSubCategory('');
                          }
                        }} 
                        className={`px-6 py-2.5 rounded-full text-[18px] font-bold whitespace-nowrap transition-all shadow-sm shrink-0 ${activeCategory === cat ? 'bg-[#E67E22] text-white shadow-md' : 'bg-white text-orange-400 border border-orange-100 hover:border-orange-300'}`}
                      >
                        {cat}
                        {cat === NO_PHOTO_FILTER && <span className="ml-1.5 text-[14px] opacity-80">({recipes.filter(r => !String(r.imageUrl || '').trim()).length})</span>}
                      </button>
                    ))}
                  </div>

                  {/* 子分類標籤動態顯示 */}
                  {activeCategory !== '全部' && activeCategory !== '⏳ 待嘗試' && activeCategory !== NO_PHOTO_FILTER && (categories.find(c => c.name === activeCategory)?.subcategories?.length || 0) > 0 && (
                    <motion.div 
                      initial={{ opacity: 0, y: -10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="flex items-center gap-3 overflow-x-auto no-scrollbar pl-12 py-3 flex-nowrap shrink-0 scroll-smooth touch-pan-x"
                    >
                      <button 
                        onClick={() => setActiveSubCategory('')}
                        className={`px-6 py-3 rounded-2xl text-[18px] font-black transition-all shadow-sm shrink-0 ${!activeSubCategory ? 'bg-orange-100 text-orange-600 ring-2 ring-orange-200' : 'bg-white text-slate-400 border border-orange-50 hover:border-orange-200 hover:text-orange-500'}`}
                      >
                        全部次類
                      </button>
                      {(categories.find(c => c.name === activeCategory)?.subcategories || []).map(sub => (
                        <button 
                          key={sub.id} 
                          onClick={() => setActiveSubCategory(sub.name === activeSubCategory ? '' : sub.name)}
                          className={`px-6 py-3 rounded-2xl text-[18px] font-black whitespace-nowrap transition-all shadow-sm shrink-0 ${activeSubCategory === sub.name ? 'bg-orange-100 text-orange-600 ring-2 ring-orange-200' : 'bg-white text-slate-400 border border-orange-50 hover:border-orange-200 hover:text-orange-500'}`}
                        >
                          {sub.name}
                        </button>
                      ))}
                    </motion.div>
                  )}
                </div>
                <div className="flex items-center gap-4 shrink-0">
                  <div className="flex items-center gap-3">
                    <span className="text-[12px] font-black text-slate-300 uppercase tracking-widest">排序</span>
                    <select 
                      value={sortBy} 
                      onChange={(e) => setSortBy(e.target.value as any)}
                      className="bg-white border border-orange-100 rounded-xl px-4 py-2 text-[18px] font-bold text-orange-600 outline-none focus:border-orange-300 shadow-sm"
                    >
                      <option value="createdAt">建立日期</option>
                      <option value="updatedAt">最後修改</option>
                      <option value="category">分類</option>
                      <option value="title">標題</option>
                    </select>
                  </div>
                  <button 
                    onClick={() => setSortOrder(prev => prev === 'asc' ? 'desc' : 'asc')}
                    className="px-5 py-2 bg-white border border-orange-100 rounded-xl text-[18px] font-black text-orange-400 hover:bg-orange-50 shadow-sm active:scale-95 transition-all"
                  >
                    {sortOrder === 'desc' ? '遞減 ↓' : '遞增 ↑'}
                  </button>
                </div>
              </div>
            </div>
          </header>
        )}

        <main>
          {view === AppView.LIST && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 animate-in fade-in no-print">
              {!isRecipesLoading ? (
                <>
                  {filteredRecipes.map((recipe, index) => (
                    <React.Fragment key={recipe.id}>
                      <RecipeCard recipe={recipe} onClick={(r) => { setSelectedRecipe(r); setView(AppView.DETAIL); }} />
                      {!isPremiumUser && (index + 1) % 5 === 0 && (
                        <div className="col-span-full h-32 bg-[#F2E8DB]/20 rounded-[32px] border-2 border-dashed border-[#E8DCCB]/50 flex flex-col items-center justify-center mb-6">
                           <span className="text-sm font-black text-[#8B5E3C]/40 uppercase tracking-[0.2em]">廣告推薦</span>
                           <span className="text-[10px] font-bold text-slate-400 mt-1">(免費版限定)</span>
                        </div>
                      )}
                    </React.Fragment>
                  ))}
                  {filteredRecipes.length === 0 && (
                    <div className="col-span-full py-20 text-center bg-white rounded-[32px] border border-dashed border-orange-100 flex flex-col items-center gap-4">
                      <div className="text-4xl">🔍</div>
                      <div className="space-y-1">
                        <p className="text-orange-400 font-bold">找不到相關食譜，要不要換個關鍵字試試？</p>
                        <p className="text-slate-300 text-xs text-center">可以嘗試搜尋具體的材料，如「奶油」、「法國麵粉」等</p>
                      </div>
                      {searchQuery && (
                        <button 
                          onClick={() => setSearchQuery('')}
                          className="mt-2 text-xs font-black text-white bg-[#E67E22] px-6 py-2 rounded-xl shadow-md active:scale-95"
                        >
                          回全部食譜
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="col-span-full py-20 text-center text-orange-300 font-bold bg-white rounded-[32px] border border-dashed border-orange-100 flex flex-col items-center gap-4">
                  <div className="w-10 h-10 border-4 border-orange-200 border-t-orange-500 rounded-full animate-spin"></div>
                  正在從雲端同步您的筆記...
                </div>
              )}
            </div>
          )}

          {view === AppView.SCALING && (
            <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4">
              <h2 className="text-2xl font-black text-[#E67E22] flex items-center gap-2 print:hidden">分量換算</h2>
              <div className="bg-white px-4 py-8 sm:p-8 rounded-[40px] border border-orange-50 shadow-md space-y-10 print:hidden">
                <div>
                  <label className="block text-lg font-black text-slate-700 mb-3">1. 選擇食譜</label>
                  <select 
                    value={scalingRecipeId || ''} 
                    onChange={(e) => {
                      setScalingRecipeId(e.target.value);
                      const r = recipes.find(rec => rec.id === e.target.value);
                      if (r) setTargetQuantity(r.quantity || 1);
                      setReverseScalingBase(null);
                    }}
                    className="w-full px-5 py-4 bg-orange-50/30 border-2 border-orange-100 rounded-2xl text-lg font-bold outline-none focus:border-orange-300 transition-all"
                  >
                    <option value="">-- 請選擇食譜 --</option>
                    {recipes.map(r => <option key={r.id} value={r.id}>{r.title}</option>)}
                  </select>
                </div>

                {scalingRecipe && (
                  <div className="space-y-12 animate-in fade-in">
                    <div className="space-y-6">
                      <label className="block text-lg font-black text-slate-700">2. 產量換算</label>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                        <div className="space-y-3">
                          <label className="text-sm sm:text-base font-black text-green-600 uppercase tracking-wider">食譜基準</label>
                          <div className="bg-slate-50 p-5 rounded-2xl text-center text-3xl font-black text-slate-400 border border-slate-100">{scalingRecipe.quantity || 1} 份</div>
                        </div>
                        <div className="space-y-3">
                          <label className="text-sm sm:text-base font-black text-[#E67E22] uppercase tracking-wider">目標產出</label>
                          <div className="relative">
                            <input 
                              type="number" 
                              step="0.1" 
                              value={targetQuantity.toFixed(1).replace(/\.0$/, '')} 
                              onChange={(e) => {
                                setTargetQuantity(Math.max(0.1, parseFloat(e.target.value) || 1));
                                setReverseScalingBase(null);
                              }} 
                              className="w-full p-5 bg-orange-50 border-2 border-orange-200 rounded-2xl text-3xl font-black text-orange-600 text-center outline-none focus:border-orange-400 transition-all pr-12" 
                            />
                            <span className="absolute right-5 top-1/2 -translate-y-1/2 text-xl font-black text-orange-400 pointer-events-none">份</span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className={`bg-orange-50/20 rounded-[40px] border border-orange-100 overflow-hidden transition-all duration-500 ease-in-out ${(['餡料', '果醬', '抹醬/其他'].includes(scalingRecipe?.category || '')) ? 'max-h-0 opacity-0 pointer-events-none' : 'max-h-[2000px] opacity-100'}`}>
                      <button 
                        type="button"
                        onClick={() => {
                          if (!isPremiumUser) {
                            triggerUpgradePrompt(true);
                            return;
                          }
                          setIsMoldPanelOpen(!isMoldPanelOpen);
                        }}
                        className={`w-full px-6 py-5 flex items-center justify-between ${isPremiumUser ? 'bg-orange-100/30 hover:bg-orange-100/50' : 'bg-[#F5E6D3]/50'} transition-colors text-left`}
                      >
                        <span className={`text-lg font-black ${isPremiumUser ? 'text-orange-700' : 'text-[#8B5E3C]'}`}>3. 模具體積換算 (跨形狀互換工具) {!isPremiumUser && '(VIP)'}</span>
                        <span className={`text-orange-400 transition-transform duration-300 ${isMoldPanelOpen ? 'rotate-180' : ''}`}>▼</span>
                      </button>


                      <div className={`transition-all duration-500 ease-in-out ${isMoldPanelOpen ? 'max-h-[2000px] opacity-100 py-8 px-4 sm:p-8' : 'max-h-0 opacity-0 py-0 px-4 overflow-hidden'}`}>
                        <div className="space-y-8">
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-10">
                            <div className="space-y-5">
                              <div className="flex flex-col gap-3 px-1">
                                 <span className="text-sm sm:text-base font-black text-slate-500 uppercase tracking-widest">原本食譜模具</span>
                                 <select 
                                    onChange={(e) => {
                                      handleApplyMoldPreset('source', e.target.value);
                                      setReverseScalingBase(null);
                                    }} 
                                    className="w-full px-4 py-3 bg-white border border-orange-100 rounded-xl text-sm font-bold outline-none"
                                  >
                                    {MOLD_PRESETS.map(p => <option key={`src-preset-${p.name}`} value={p.name}>{p.name}</option>)}
                                 </select>
                                 <div className="flex bg-white rounded-xl p-1.5 border border-orange-100 shadow-sm mt-1">
                                    <button type="button" onClick={() => { setSourceMold(p => ({...p, type: 'circular'})); setReverseScalingBase(null); }} className={`flex-1 px-3 py-2 rounded-lg text-xs font-black transition-all ${sourceMold.type === 'circular' ? 'bg-orange-500 text-white' : 'text-orange-400 hover:bg-orange-50'}`}>🔘 圓形</button>
                                    <button type="button" onClick={() => { setSourceMold(p => ({...p, type: 'rectangular'})); setReverseScalingBase(null); }} className={`flex-1 px-3 py-2 rounded-lg text-xs font-black transition-all ${sourceMold.type === 'rectangular' ? 'bg-orange-500 text-white' : 'text-orange-400 hover:bg-orange-50'}`}>🟦 方形</button>
                                 </div>
                              </div>
                              <div className="bg-white p-6 rounded-3xl border border-orange-50 space-y-4 shadow-sm">
                                {sourceMold.type === 'circular' ? (
                                  <div className="flex items-center gap-3">
                                    <span className="text-base font-bold text-slate-400 w-12">直徑</span>
                                    <div className="relative flex-1">
                                      <input type="number" value={sourceMold.diameter || ''} onChange={e => { setSourceMold(p => ({...p, diameter: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-slate-50 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-300 pointer-events-none">cm</span>
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    <div className="flex items-center gap-3">
                                      <span className="text-base font-bold text-slate-400 w-12">長度</span>
                                      <div className="relative flex-1">
                                        <input type="number" value={sourceMold.length || ''} onChange={e => { setSourceMold(p => ({...p, length: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-slate-50 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-300 pointer-events-none">cm</span>
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-3">
                                      <span className="text-base font-bold text-slate-400 w-12">寬度</span>
                                      <div className="relative flex-1">
                                        <input type="number" value={sourceMold.width || ''} onChange={e => { setSourceMold(p => ({...p, width: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-slate-50 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-300 pointer-events-none">cm</span>
                                      </div>
                                    </div>
                                  </>
                                )}
                                <div className="flex items-center gap-3 border-t border-slate-50 pt-3">
                                  <span className="text-base font-bold text-slate-400 w-12">高度</span>
                                  <div className="relative flex-1">
                                    <input type="number" value={sourceMold.height || ''} onChange={e => { setSourceMold(p => ({...p, height: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-slate-50 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-300 pointer-events-none">cm</span>
                                  </div>
                                </div>
                              </div>
                            </div>
                            <div className="space-y-5">
                              <div className="flex flex-col gap-3 px-1">
                                 <span className="text-sm sm:text-base font-black text-[#E67E22] uppercase tracking-widest">我要用的模具</span>
                                 <select 
                                    onChange={(e) => {
                                      handleApplyMoldPreset('target', e.target.value);
                                      setReverseScalingBase(null);
                                    }} 
                                    className="w-full px-4 py-3 bg-white border border-orange-100 rounded-xl text-sm font-bold outline-none"
                                  >
                                    {MOLD_PRESETS.map(p => <option key={`tgt-preset-${p.name}`} value={p.name}>{p.name}</option>)}
                                 </select>
                                 <div className="flex bg-white rounded-xl p-1.5 border border-orange-100 shadow-sm mt-1">
                                    <button type="button" onClick={() => { setTargetMold(p => ({...p, type: 'circular'})); setReverseScalingBase(null); }} className={`flex-1 px-3 py-2 rounded-lg text-xs font-black transition-all ${targetMold.type === 'circular' ? 'bg-orange-500 text-white' : 'text-orange-400 hover:bg-orange-50'}`}>🔘 圓形</button>
                                    <button type="button" onClick={() => { setTargetMold(p => ({...p, type: 'rectangular'})); setReverseScalingBase(null); }} className={`flex-1 px-3 py-2 rounded-lg text-xs font-black transition-all ${targetMold.type === 'rectangular' ? 'bg-orange-500 text-white' : 'text-orange-400 hover:bg-orange-50'}`}>🟦 方形</button>
                                 </div>
                              </div>
                              <div className="bg-white p-6 rounded-3xl border border-orange-100 shadow-md">
                                {targetMold.type === 'circular' ? (
                                  <div className="flex items-center gap-3">
                                    <span className="text-base font-bold text-slate-400 w-12">直徑</span>
                                    <div className="relative flex-1">
                                      <input type="number" value={targetMold.diameter || ''} onChange={e => { setTargetMold(p => ({...p, diameter: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-orange-50/30 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-orange-300 pointer-events-none">cm</span>
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    <div className="flex items-center gap-3">
                                      <span className="text-base font-bold text-slate-400 w-12">長度</span>
                                      <div className="relative flex-1">
                                        <input type="number" value={targetMold.length || ''} onChange={e => { setTargetMold(p => ({...p, length: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-orange-50/30 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-orange-300 pointer-events-none">cm</span>
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-3">
                                      <span className="text-base font-bold text-slate-400 w-12">寬度</span>
                                      <div className="relative flex-1">
                                        <input type="number" value={targetMold.width || ''} onChange={e => { setTargetMold(p => ({...p, width: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-orange-50/30 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-orange-300 pointer-events-none">cm</span>
                                      </div>
                                    </div>
                                  </>
                                )}
                                <div className="flex items-center gap-3 border-t border-orange-50 pt-3">
                                  <span className="text-base font-bold text-slate-400 w-12">高度</span>
                                  <div className="relative flex-1">
                                    <input type="number" value={targetMold.height || ''} onChange={e => { setTargetMold(p => ({...p, height: parseFloat(e.target.value) || 0})); setReverseScalingBase(null); }} className="w-full text-xl font-black bg-orange-50/30 rounded-xl px-3 py-2.5 outline-none text-slate-700 text-center pr-10" placeholder="0" />
                                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-orange-300 pointer-events-none">cm</span>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </div>
                          <div className="flex flex-col sm:flex-row items-center gap-8 pt-6 border-t border-orange-100/50">
                            <div className="flex-1 text-center sm:text-left">
                              <span className="text-base sm:text-lg font-black text-slate-500 uppercase tracking-widest">總換算倍率</span>
                              <div className="text-5xl sm:text-6xl font-black text-orange-600 tabular-nums mt-1">
                                {scalingFactor.toFixed(2)}
                                <span className="text-xl ml-1">x</span>
                              </div>
                            </div>
                            <div className="text-xs sm:text-sm font-bold text-orange-500 italic bg-orange-50 px-5 py-3 rounded-2xl border border-orange-100 shadow-sm">
                              💡 倍率已自動即時套用至下方清單
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {scalingRecipe && (
                <div className="pt-6 border-t border-orange-50">
                  {/* 列印專用標題 */}
                  <div className="hidden print:block mb-8 print:mb-3 border-b-2 border-orange-200 pb-4 print:pb-2">
                    <h1 className="text-3xl font-black text-slate-800">{scalingRecipe.title}</h1>
                    <p className="text-orange-600 font-bold mt-2">換算後｜換算倍率: {scalingFactor.toFixed(2)}x</p>
                  </div>

                  {/* 換算後摘要資訊 */}
                  <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm flex flex-wrap gap-y-6 items-center justify-around text-center mb-8 print:p-2 print:mb-3">
                    {(() => {
                      const items = [];
                      const isPineappleCake = scalingRecipe.subcategory === '鳳梨酥';
                      if (scalingRecipe.category === '中式點心' && !isPineappleCake) {
                        getSplitWeightEntries(scalingRecipe, 'crust').forEach((w, wi) => {
                          items.push(
                            <div key={`crust_scale_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">⚖️ {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>油皮重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{Number(w.weight).toFixed(1).replace(/\.0$/, '')}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(scalingRecipe, 'oilPaste').forEach((w, wi) => {
                          items.push(
                            <div key={`oilPaste_scale_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">🧈 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>油酥重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{Number(w.weight).toFixed(1).replace(/\.0$/, '')}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(scalingRecipe, 'filling').forEach((w, wi) => {
                          items.push(
                            <div key={`filling_pastry_scale_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">🌰 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>餡料重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{Number(w.weight).toFixed(1).replace(/\.0$/, '')}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        items.push(
                          <div key="quantity_pastry_scale" className="flex-1 min-w-[80px] space-y-1.5">
                            <div className="text-xs font-black text-slate-400 uppercase">🔢 份數</div>
                            <div className="text-2xl font-black text-slate-700 tabular-nums">
                              {targetQuantity.toFixed(1).replace(/\.0$/, '')}
                              <span className="text-sm font-bold text-slate-400 ml-0.5">顆</span>
                            </div>
                          </div>
                        );
                      } else {
                        const isPineappleCake = scalingRecipe.subcategory === '鳳梨酥';
                        getSplitWeightEntries(scalingRecipe, 'dough').forEach((w, wi) => {
                          items.push(
                            <div key={`sc_dough_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[170px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">
                                ⚖️ {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>{isPineappleCake ? '麵團重量' : '麵團/糊重'} (克)</>}
                              </div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">
                                {Number(w.weight).toFixed(1).replace(/\.0$/, '')}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span>
                              </div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(scalingRecipe, 'filling').forEach((w, wi) => {
                          items.push(
                            <div key={`sc_filling_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[170px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">
                                🌰 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>{isPineappleCake ? '餡料重' : '內餡重'} (克)</>}
                              </div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">
                                {Number(w.weight).toFixed(1).replace(/\.0$/, '')}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span>
                              </div>
                            </div>
                          );
                        });
                        items.push(
                          <div key="quantity_gen_scale" className="flex-1 min-w-[100px] space-y-1.5">
                            <div className="text-xs font-black text-slate-400 uppercase">
                              🔢 {isPineappleCake ? '份數' : '製作份數'}
                            </div>
                            <div className="text-2xl font-black text-slate-700 tabular-nums">
                              {targetQuantity.toFixed(1).replace(/\.0$/, '')}
                              <span className="text-sm font-bold text-slate-400 ml-0.5">{isPineappleCake ? '顆' : '份'}</span>
                            </div>
                          </div>
                        );
                      }

                      return items.map((item, idx) => (
                        <React.Fragment key={idx}>
                          {item}
                          {idx < items.length - 1 && (
                            <div className="w-px h-10 bg-orange-50 hidden sm:block" />
                          )}
                        </React.Fragment>
                      ));
                    })()}
                  </div>

                  <div className="flex flex-col sm:flex-row justify-between items-center gap-4 sm:gap-0 mb-8 print:hidden">
                    <div className="flex flex-col gap-1">
                      <h3 className="text-xl font-black text-slate-800">換算結果清單</h3>
                      <span className="text-xs font-bold text-orange-400">
                        💡 提示：直接修改材料重量可進行「逆算」
                      </span>
                    </div>
                    <div className="flex flex-col sm:flex-row items-center gap-4 sm:gap-3">
                      <span className="text-sm sm:text-sm font-black text-orange-500 bg-orange-50 px-6 py-2.5 rounded-full border border-orange-100 shadow-sm">目前總倍率: {scalingFactor.toFixed(2)}x</span>
                      <button 
                        onClick={() => {
                          if (!isPremiumUser) {
                            triggerUpgradePrompt(true);
                            return;
                          }
                          printWithTitle(`${scalingRecipe?.title || '食譜'}（換算 ${scalingFactor.toFixed(2).replace(/\.?0+$/, '')} 倍）`);
                        }} 
                        className="w-auto px-6 py-3 bg-orange-500 text-white rounded-2xl text-sm font-black shadow-lg hover:bg-orange-600 transition-all flex items-center gap-2 active:scale-95"
                      >
                        <span className="text-xl">🖨️</span>
                        <span>列印 / 存為 PDF {!isPremiumUser && '(VIP)'}</span>
                      </button>
                    </div>
                  </div>
                  <div className="bg-orange-50/20 px-4 py-8 sm:p-8 rounded-[40px] border border-orange-50 print:bg-white print:border-none print:p-0 max-w-3xl mx-auto print:max-w-none print:flex print:flex-wrap print:justify-between print:gap-y-3 print-flow">
                    {scalingRecipe.sectionsOrder?.map(secKey => {
                       const sectionIngredients = 
                         secKey === 'ingredients' ? scalingRecipe.ingredients :
                         secKey === 'liquidStarterIngredients' ? scalingRecipe.liquidStarterIngredients :
                         secKey === 'fillingIngredients' ? scalingRecipe.fillingIngredients :
                         secKey === 'decorationIngredients' ? scalingRecipe.decorationIngredients :
                         secKey === 'customSectionIngredients' ? scalingRecipe.customSectionIngredients : [];
                       
                       const sectionTitle = 
                         secKey === 'ingredients' ? (scalingRecipe.mainSectionName || "主材料") :
                         secKey === 'liquidStarterIngredients' ? (scalingRecipe.liquidStarterName || "液種 / 老麵") :
                         secKey === 'fillingIngredients' ? (scalingRecipe.fillingSectionName || "內餡製作") :
                         secKey === 'decorationIngredients' ? (scalingRecipe.decorationSectionName || "裝飾 / 表層") :
                         secKey === 'customSectionIngredients' ? (scalingRecipe.customSectionName || "其他區塊") : "";

                       return (
                         <DisplayIngredientSection 
                           key={secKey} 
                           ingredients={sectionIngredients || []} 
                           title={sectionTitle} 
                           isBaking={scalingRecipe.isBakingRecipe} 
                           showPercentage={true} 
                           scalingFactor={scalingFactor}
                           onReverseScale={isPremiumUser ? (idx, newAmt) => handleReverseScale(secKey, idx, newAmt) : undefined}
                           baseIngredientIndex={reverseScalingBase?.sectionKey === secKey ? reverseScalingBase.index : null}
                         />
                       );
                    })}
                  </div>

                  {/* 關聯食譜區塊 (換算頁面) */}
                  <div className="mt-12">
                    <RelatedRecipesSection 
                      currentRecipe={scalingRecipe!} 
                      allRecipes={recipes}
                      onLink={handleLinkRecipe}
                      onUnlink={handleUnlinkRecipe}
                      onJump={(r) => { 
                        setScalingRecipeId(r.id); 
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {view === AppView.COLLECTION && (
            <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 no-print">
              <h2 className="text-2xl font-black text-[#E67E22] flex items-center gap-2">烘焙知識庫</h2>

              {/* AI 快速筆記助手 (Smart Paste) */}
              <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                <div className="flex justify-between items-center mb-1">
                  <label className="text-xs font-black text-orange-600 uppercase tracking-widest flex items-center gap-2">
                     ✨ AI 快速筆記助手
                    {subscriptionStatus !== 'active' && !isAdmin && (
                      <span className="bg-orange-100 text-[#E67E22] px-2 py-0.5 rounded-lg text-[10px] border border-orange-200">Premium</span>
                    )}
                  </label>
                </div>
                <div className="relative">
                  <textarea 
                    value={noteSmartPasteText}
                    onChange={(e) => setNoteSmartPasteText(e.target.value)}
                    placeholder="貼上亂糟糟的筆記（例如 Line 訊息、網頁複製內容）..."
                    className="w-full h-32 px-4 py-4 bg-slate-50 border border-orange-100 rounded-2xl text-xs outline-none focus:bg-white focus:ring-2 focus:ring-orange-100 transition-all leading-relaxed whitespace-pre-wrap break-words"
                    style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  />
                  <button 
                    onClick={handleNoteSmartPaste}
                    disabled={isNoteAiParsing || !noteSmartPasteText.trim()}
                    className={`absolute bottom-4 right-4 px-6 py-2.5 rounded-xl font-black text-xs shadow-lg flex items-center gap-2 transition-all active:scale-95 ${(isNoteAiParsing || !noteSmartPasteText.trim()) ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-[#E67E22] text-white hover:bg-orange-600'}`}
                  >
                    {isNoteAiParsing ? (
                      <>
                        <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        <span>正在解析中...</span>
                      </>
                    ) : (
                      <>
                        <span>🚀 AI 即刻解析</span>
                      </>
                    )}
                  </button>
                </div>
                <p className="text-[10px] text-slate-400 font-bold ml-1">💡 貼入內容後點擊解析，AI 將自動填充標題、師傅名稱與重點內容。</p>
              </div>

              <div id="knowledge-form" className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-6">
                <div className="space-y-3">
                  <h3 className="text-sm font-black text-slate-700">{editingNoteId ? '✏️ 編輯心得或技巧' : '✍️ 新增心得或技巧'}</h3>
                  <input type="text" placeholder="標題 (例如：鹽可頌滾圓)" value={newNote.title || ''} onChange={e => setNewNote(p => ({ ...p, title: e.target.value }))} className="w-full px-4 py-2 bg-orange-50/30 rounded-xl text-sm outline-none border border-orange-50 focus:border-orange-200 transition-all" />
                  <input type="text" placeholder="師傅/老師名稱" value={newNote.master || ''} onChange={e => setNewNote(p => ({ ...p, master: e.target.value }))} className="w-full px-4 py-2 bg-orange-50/30 rounded-xl text-sm outline-none border border-orange-50 focus:border-orange-200 transition-all" />
                  <textarea 
                    placeholder="重點內容或連結..." 
                    value={newNote.content || ''} 
                    onChange={e => setNewNote(p => ({ ...p, content: e.target.value }))} 
                    className="w-full px-4 py-3 bg-orange-50/30 rounded-xl text-sm outline-none border border-orange-50 h-32 transition-all focus:border-orange-200 whitespace-pre-wrap break-words" 
                    style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  />
                  
                  {/* Image Attachment Section */}
                  <div 
                    onDragOver={handleNoteDragOver}
                    onDrop={handleNoteDrop}
                    onPaste={handleNotePaste}
                    className="p-4 bg-orange-50/10 border border-dashed border-orange-100 rounded-2xl space-y-3"
                  >
                    <div className="flex flex-wrap items-center gap-3">
                      <button 
                        type="button"
                        onClick={() => noteImageInputRef.current?.click()}
                        className="px-4 py-2 bg-white border border-orange-100 rounded-xl text-xs font-black text-orange-600 hover:bg-orange-50 shadow-sm transition-all flex items-center gap-2 active:scale-95"
                      >
                        <Camera size={14} />
                        <span>上傳圖片</span>
                      </button>
                      <input 
                        type="file" 
                        ref={noteImageInputRef} 
                        onChange={handleNoteImageUpload} 
                        className="hidden" 
                        accept="image/*" 
                      />
                      <span className="text-[10px] text-slate-400 font-bold">或將圖片檔案拖曳至此、於此區塊內貼上圖片</span>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-400 font-bold shrink-0">圖片網址:</span>
                      <input 
                        type="text" 
                        placeholder="可直接貼上或輸入外部圖片連結 (https://...)" 
                        value={newNote.image_url || ''} 
                        onChange={e => setNewNote(p => ({ ...p, image_url: e.target.value }))} 
                        className="flex-grow px-3 py-1.5 bg-white border border-orange-50 rounded-xl text-xs outline-none focus:border-orange-200 transition-all"
                      />
                    </div>

                    {newNote.image_url && (
                      <div className="relative w-full max-h-[160px] overflow-hidden rounded-xl border border-orange-50 flex items-center justify-center bg-slate-50">
                        <img 
                          src={newNote.image_url} 
                          alt="預覽圖片" 
                          className="max-h-[160px] object-contain w-full"
                        />
                        <button 
                          type="button"
                          onClick={() => setNewNote(p => ({ ...p, image_url: '' }))}
                          className="absolute top-2 right-2 p-1.5 bg-black/60 hover:bg-black text-white rounded-full transition-all active:scale-95"
                          title="移除圖片"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    )}
                  </div>

                  {editingNoteId ? (
                    <div className="flex gap-2">
                      <button onClick={handleSaveEditedNote} className="flex-1 py-3 bg-[#E67E22] text-white rounded-xl font-bold text-sm shadow-md active:scale-95 transition-all hover:bg-orange-600">儲存修改</button>
                      <button onClick={handleCancelEditNote} className="py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-xl font-bold text-sm transition-all active:scale-95">取消</button>
                    </div>
                  ) : (
                    <button onClick={handleAddNote} className="w-full py-3 bg-[#E67E22] text-white rounded-xl font-bold text-sm shadow-md active:scale-95 transition-all hover:bg-orange-600">新增筆記</button>
                  )}
                </div>
                <div className="pt-6 space-y-4 border-t border-orange-50">
                  <div className="flex items-center gap-2 bg-orange-50/20 px-4 py-2.5 rounded-xl border border-orange-50 focus-within:border-orange-200 transition-all">
                    <span className="text-orange-400">🔍</span>
                    <input 
                      type="text" 
                      placeholder="搜尋筆記標題、內容或老師..." 
                      value={knowledgeSearchQuery} 
                      onChange={e => setKnowledgeSearchQuery(e.target.value)} 
                      className="w-full bg-transparent text-sm outline-none placeholder-orange-300"
                    />
                    {knowledgeSearchQuery && (
                      <button onClick={() => setKnowledgeSearchQuery('')} className="text-xs text-orange-400 hover:text-orange-600 font-bold">清除</button>
                    )}
                  </div>
                  {filteredKnowledge.map(kn => {
                    const isExpanded = !!expandedNoteIds[kn.id];
                    return (
                      <div 
                        id={`note-${kn.id}`} 
                        key={kn.id} 
                        onClick={() => toggleNoteExpand(kn.id)}
                        className="p-5 bg-orange-50/20 rounded-2xl border border-orange-50 relative group transition-all hover:shadow-sm cursor-pointer select-none"
                      >
                        {/* 寬螢幕（視窗夠寬）：編輯／移除在右上角，滑鼠移上去才出現 */}
                        <div 
                          className="absolute top-4 right-4 hidden xl:flex gap-2 text-xs xl:opacity-0 xl:group-hover:opacity-100 transition-opacity z-10"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button 
                            type="button"
                            onClick={() => {
                              setNewNote({ title: kn.title, master: kn.master || '', content: kn.content, image_url: kn.image_url || '' });
                              setEditingNoteId(kn.id);
                              try {
                                const formElement = document.getElementById('knowledge-form');
                                if (formElement) {
                                  formElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                } else {
                                  window.scrollTo({ top: 0, behavior: 'smooth' });
                                }
                              } catch (e) {
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }
                            }} 
                            className="px-2.5 py-1 bg-orange-100 hover:bg-orange-200 text-orange-600 font-bold rounded-lg transition-all active:scale-95 shadow-sm"
                          >
                            編輯
                          </button>
                          <button 
                            type="button"
                            onClick={() => triggerConfirm(() => {
                              setKnowledge(knowledge.filter(k => k.id !== kn.id));
                              if (editingNoteId === kn.id) {
                                handleCancelEditNote();
                              }
                            })} 
                            className="px-2.5 py-1 bg-red-50 hover:bg-red-100 text-red-500 font-bold rounded-lg transition-all active:scale-95 shadow-sm"
                          >
                            移除
                          </button>
                        </div>
                        {/* 手機、平板、電腦半個視窗：標題自己一整行，老師和按鈕放在標題下面 */}
                        <div className="mb-2 xl:flex xl:justify-between xl:items-start xl:pr-12">
                          <h4 className="font-bold text-slate-800 text-base xl:flex-1 xl:pr-2">{kn.title}</h4>
                          <div className="flex items-center gap-2 mt-2 xl:mt-0 xl:shrink-0">
                            {kn.master && (
                              <span className="text-xs text-orange-500 font-bold bg-white px-2.5 py-1 rounded-lg shadow-sm truncate min-w-0">
                                {kn.master}
                              </span>
                            )}
                            <div className="flex xl:hidden gap-2 text-xs ml-auto shrink-0" onClick={(e) => e.stopPropagation()}>
                          <button 
                            type="button"
                            onClick={() => {
                              setNewNote({ title: kn.title, master: kn.master || '', content: kn.content, image_url: kn.image_url || '' });
                              setEditingNoteId(kn.id);
                              try {
                                const formElement = document.getElementById('knowledge-form');
                                if (formElement) {
                                  formElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                } else {
                                  window.scrollTo({ top: 0, behavior: 'smooth' });
                                }
                              } catch (e) {
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }
                            }} 
                            className="px-2.5 py-1 bg-orange-100 hover:bg-orange-200 text-orange-600 font-bold rounded-lg transition-all active:scale-95 shadow-sm"
                          >
                            編輯
                          </button>
                          <button 
                            type="button"
                            onClick={() => triggerConfirm(() => {
                              setKnowledge(knowledge.filter(k => k.id !== kn.id));
                              if (editingNoteId === kn.id) {
                                handleCancelEditNote();
                              }
                            })} 
                            className="px-2.5 py-1 bg-red-50 hover:bg-red-100 text-red-500 font-bold rounded-lg transition-all active:scale-95 shadow-sm"
                          >
                            移除
                          </button>
                            </div>
                            <span className="text-slate-400 text-xs font-bold w-4 h-4 flex items-center justify-center shrink-0">
                              {isExpanded ? '▼' : '▶'}
                            </span>
                          </div>
                        </div>
                        
                        {isExpanded && (
                          <div className="mt-3 animate-in fade-in slide-in-from-top-1 space-y-4">
                            <div 
                              className="text-[16px] text-slate-700 leading-[1.8] whitespace-pre-wrap break-words font-sans"
                              style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: '1.8' }}
                            >
                              {(typeof kn.content === 'string') 
                                ? kn.content.replace(/\\n/g, '\n') 
                                : ''}
                            </div>
                            {kn.image_url && (
                              <div 
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setLightboxImage(kn.image_url!);
                                }}
                                className="relative rounded-2xl overflow-hidden border border-orange-50 max-h-[240px] w-full flex items-center justify-center bg-slate-50 shadow-sm cursor-zoom-in group"
                              >
                                <img 
                                  src={kn.image_url} 
                                  alt="筆記附圖" 
                                  className="max-h-[240px] w-full object-cover group-hover:scale-105 transition-all duration-300"
                                />
                                <div className="absolute inset-0 bg-black/10 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                  <span className="bg-black/60 px-3 py-1.5 rounded-full text-white text-xs font-bold flex items-center gap-1.5">
                                    🔍 點擊放大
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        <div className="mt-3 text-xs text-orange-300">{new Date(kn.createdAt).toLocaleDateString('zh-TW')}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {(view === AppView.CREATE || view === AppView.EDIT) && (
            <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 no-print">
              <div className="flex justify-between items-center">
                <h2 className="text-2xl font-black text-[#E67E22]">{view === AppView.CREATE ? '建立新配方' : '編輯配方'}</h2>
                <button onClick={() => setView(AppView.MANAGE_CATEGORIES)} className="p-2.5 bg-white border border-orange-100 rounded-xl shadow-sm text-sm font-bold text-orange-600 flex items-center gap-2 hover:bg-orange-50 transition-all active:scale-95">⚙️ 分類管理</button>
              </div>
              <div className="space-y-6 px-4 sm:px-0">
                {/* 0. 圖片預留位 (優先顯示) */}
                <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                  <label className="block text-xs font-black text-orange-600 uppercase tracking-widest flex items-center gap-2 mb-2">
                    <ImageIcon size={16} /> 📸作品照片展示區
                  </label>
                  <div
                    tabIndex={0}
                    onPaste={handleCoverPaste}
                    title="可以按 Ctrl＋V 貼上複製的圖片"
                    className="aspect-video bg-orange-50/20 rounded-3xl border-2 border-dashed border-orange-100 flex items-center justify-center overflow-hidden relative group transition-all hover:bg-orange-50/40 outline-none focus:border-orange-400 focus:ring-4 focus:ring-orange-100"
                  >
                    {formRecipe.imageUrl ? (
                      <>
                        <img src={formRecipe.imageUrl} className="w-full h-full object-cover" alt="預覽" referrerPolicy="no-referrer" />
                        {/* 換照片／刪除照片：手機沒有滑鼠移上去的效果，所以按鈕一直顯示在右下角 */}
                        <div className="absolute bottom-3 right-3 flex items-center gap-2">
                          <button type="button" onClick={() => recipeImageInputRef.current?.click()} aria-label="更換照片" title="更換照片" className="p-2.5 bg-white/90 rounded-full text-orange-600 shadow-md hover:bg-white transition-all active:scale-95"><Camera size={20} /></button>
                          <button type="button" onClick={() => setFormRecipe(prev => ({ ...prev, imageUrl: '' }))} aria-label="刪除照片" title="刪除照片" className="p-2.5 bg-red-500/90 rounded-full text-white shadow-md hover:bg-red-600 transition-all active:scale-95"><Trash2 size={20} /></button>
                        </div>
                      </>
                    ) : (
                      <button onClick={() => recipeImageInputRef.current?.click()} className="flex flex-col items-center gap-3 text-orange-300 hover:text-orange-500 transition-all">
                        <Camera size={48} strokeWidth={1.5} />
                        <span className="text-sm font-black">點擊上傳成品美照</span>
                        <span className="text-[11px] font-bold text-orange-300">複製的圖片也可以直接按 Ctrl＋V 貼上</span>
                      </button>
                    )}
                  </div>
                  <div className="flex justify-end">
                    <button type="button" onClick={handleCoverPasteButton} className="text-xs font-black text-orange-600 bg-orange-50 border border-orange-100 px-3 py-1.5 rounded-xl hover:bg-orange-100 transition-all active:scale-95">
                      📋 貼上複製的圖片
                    </button>
                  </div>
                  <input type="file" ref={recipeImageInputRef} onChange={handleImageUpload} className="hidden" accept="image/*" />
                </div>

                {/* 1. 快速解析貼上 (Smart Paste) & 草稿還原 */}
                <div
                  className={`relative bg-white p-6 rounded-[32px] border shadow-sm space-y-4 transition-all ${isPasteDragOver ? 'border-orange-400 ring-4 ring-orange-100' : 'border-orange-50'}`}
                  onDragEnter={handlePasteDragEnter}
                  onDragOver={handlePasteDragOver}
                  onDragLeave={handlePasteDragLeave}
                  onDrop={handlePasteDrop}
                >
                  {isPasteDragOver && (
                    <div className="absolute inset-0 z-20 rounded-[32px] bg-orange-50/90 border-2 border-dashed border-orange-400 flex flex-col items-center justify-center gap-2 pointer-events-none">
                      <Camera size={28} className="text-orange-500" />
                      <span className="text-sm font-black text-orange-600">放開就能上傳照片或 PDF</span>
                      <span className="text-[10px] font-bold text-orange-400">最多 {MAX_PASTE_IMAGES} 張／頁</span>
                    </div>
                  )}
                  <div className="flex justify-between items-center mb-1">
                    <label className="text-xs font-black text-orange-600 uppercase tracking-widest flex items-center gap-2">
                       ✨ AI 快速筆記助手
                      {subscriptionStatus !== 'active' && !isAdmin && (
                        <span className="bg-orange-100 text-[#E67E22] px-2 py-0.5 rounded-lg text-[10px] border border-orange-200">Premium</span>
                      )}
                    </label>
                    <button onClick={restoreDraft} className="text-[10px] font-black bg-orange-50 text-orange-600 px-3 py-1.5 rounded-xl border border-orange-100 hover:bg-orange-100 transition-all active:scale-95">🕒 還原最近草稿</button>
                  </div>
                  <div className="relative">
                    <textarea 
                      value={smartPasteText}
                      onChange={(e) => setSmartPasteText(e.target.value)}
                      onPaste={(e) => {
                        // 貼上的是圖片（例如 FB「複製圖片」、截圖）就加進要解析的照片
                        const files = (Array.from(e.clipboardData.items || []) as DataTransferItem[])
                          .filter(it => it.kind === 'file' && (it.type.startsWith('image/') || it.type === 'application/pdf'))
                          .map(it => it.getAsFile())
                          .filter((f): f is File => !!f);
                        if (files.length === 0) return;
                        e.preventDefault();
                        if (isAiParsing || isPreparingImages) {
                          showToast('正在處理中，請稍候再貼上');
                          return;
                        }
                        addPasteFiles(files);
                      }}
                      placeholder={pasteImages.length > 0 ? "（可留白）也可以補充說明，例如：只要第二個麵團、模具是 12 兩吐司模..." : "貼上亂糟糟的筆記（例如 Line 訊息、網頁複製內容）..."}
                      className="w-full h-32 px-4 py-4 bg-slate-50 border border-orange-100 rounded-2xl text-xs outline-none focus:bg-white focus:ring-2 focus:ring-orange-100 transition-all leading-relaxed"
                    />
                    <button 
                      onClick={handleSmartPaste}
                      disabled={isAiParsing || isPreparingImages || (!smartPasteText.trim() && pasteImages.length === 0)}
                      className={`absolute bottom-4 right-4 px-6 py-2.5 rounded-xl font-black text-xs shadow-lg flex items-center gap-2 transition-all active:scale-95 ${(isAiParsing || isPreparingImages || (!smartPasteText.trim() && pasteImages.length === 0)) ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-[#E67E22] text-white hover:bg-orange-600'}`}
                    >
                      {isAiParsing ? (
                        <>
                          <div className="w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                          <span>{pasteImages.length > 0 ? '正在讀取照片...' : '正在解析中...'}</span>
                        </>
                      ) : (
                        <>
                          <span>🚀 AI 即刻解析</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* 照片解析：上傳食譜照片（講義、食譜書、截圖），可一次多張 */}
                  <div className="space-y-3">
                    <div className="flex items-center gap-3 flex-wrap">
                      <button
                        type="button"
                        onClick={() => pasteImageInputRef.current?.click()}
                        disabled={isAiParsing || isPreparingImages || pasteImages.length >= MAX_PASTE_IMAGES}
                        className={`px-4 py-2 rounded-xl font-black text-xs border flex items-center gap-2 transition-all active:scale-95 ${(isAiParsing || isPreparingImages || pasteImages.length >= MAX_PASTE_IMAGES) ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed' : 'bg-orange-50 text-orange-600 border-orange-200 hover:bg-orange-100'}`}
                      >
                        <Camera size={14} />
                        <span>{isPreparingImages ? '處理檔案中...' : '上傳照片或 PDF'}</span>
                      </button>
                      <span className="text-[10px] text-slate-400 font-bold">
                        {pasteImages.length > 0 ? `已選 ${pasteImages.length} 張／頁（最多 ${MAX_PASTE_IMAGES}），同一份食譜的多頁會自動合併` : '講義、食譜書、截圖、PDF 都可以，可一次選多個，也可以把檔案拖曳到這個框框，或複製圖片後在文字框按 Ctrl＋V 貼上'}
                      </span>
                    </div>
                    {pasteImages.length > 0 && (
                      <div className="flex gap-2 overflow-x-auto pb-1">
                        {pasteImages.map((img, idx) => (
                          <div key={img.id} className="relative shrink-0">
                            <img src={img.dataUrl} alt={`食譜第 ${idx + 1} 張／頁`} className="w-16 h-16 object-cover rounded-xl border border-orange-100" />
                            <span className="absolute bottom-0.5 left-0.5 bg-black/50 text-white text-[9px] font-black px-1 rounded">{idx + 1}</span>
                            <button
                              type="button"
                              onClick={() => removePasteImage(img.id)}
                              disabled={isAiParsing}
                              className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-white border border-slate-200 rounded-full text-slate-500 flex items-center justify-center shadow-sm hover:text-red-500"
                              aria-label="移除這張照片"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <input type="file" ref={pasteImageInputRef} onChange={handlePasteImagesSelected} className="hidden" accept="image/*,application/pdf,.pdf" multiple />
                  </div>
                  <p className="text-[10px] text-slate-400 font-bold ml-1">💡 貼入文字或上傳照片後點擊解析，AI 將自動填充材料、重量與步驟。</p>
                </div>

                <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-6">
                  {/* 第一排：配方名稱、師傅 */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                    <div className="relative">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">📖 配方名稱</label>
                      <textarea 
                        value={formRecipe.title || ''} 
                        onChange={(e) => {
                          setFormRecipe(p => ({ ...p, title: e.target.value }));
                          // Auto-resize
                          e.target.style.height = 'auto';
                          e.target.style.height = e.target.scrollHeight + 'px';
                        }} 
                        onFocus={(e) => {
                          e.target.style.height = 'auto';
                          e.target.style.height = e.target.scrollHeight + 'px';
                        }}
                        rows={1}
                        className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all resize-none overflow-hidden" 
                        placeholder="輸入食譜標題 (支援換行)" 
                      />
                    </div>
                    <div className="relative">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">👨‍🍳 師傅 / 來源</label>
                      <input type="text" value={formRecipe.master || ''} onChange={e => setFormRecipe(p => ({ ...p, master: e.target.value }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all" placeholder="作者或出處" />
                    </div>
                  </div>

            {/* 第二排：分類下拉選單 與 保存期限 與 總時長 */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
              <div className="w-full">
                <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">📂 分類</label>
                <div className="flex flex-col gap-3">
                  <select value={formRecipe.category || ''} onChange={e => {
                    const newCat = e.target.value;
                    setFormRecipe(p => ({ ...p, category: newCat, subcategory: '' }));
                  }} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all">
                    <option value="">選擇分類</option>
                    {categories.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                  </select>
                  
                  {formRecipe.category && (categories.find(c => c.name === formRecipe.category)?.subcategories?.length || 0) > 0 && (
                    <select value={formRecipe.subcategory || ''} onChange={e => setFormRecipe(p => ({ ...p, subcategory: e.target.value }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/20 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all">
                      <option value="">選擇子分類</option>
                      {(categories.find(c => c.name === formRecipe.category)?.subcategories || []).map(sub => <option key={sub.id} value={sub.name}>{sub.name}</option>)}
                    </select>
                  )}
                </div>
              </div>
              <div className="w-full">
                <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">🕒 保存期限</label>
                <input type="text" value={formRecipe.shelfLife || ''} onChange={e => setFormRecipe(p => ({ ...p, shelfLife: e.target.value }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all" placeholder="例如：常溫 2 天" />
              </div>
              <div className="w-full">
                <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">⏲️ 總時長</label>
                <input type="text" value={formRecipe.totalDuration || ''} onChange={e => setFormRecipe(p => ({ ...p, totalDuration: e.target.value }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm font-bold focus:border-orange-200 transition-all" placeholder="例如：45 分鐘、3 小時" />
              </div>
            </div>

                  {/* 第三排：⚖️ 麵團/糊 (g)、🌰 內餡 (g)、🔢 製作份數 */}
                  <div className="space-y-6">
                    <div className={`transition-all duration-500 ease-in-out overflow-hidden ${(['餡料', '果醬', '抹醬/其他'].includes(formRecipe.category || '')) ? 'max-h-0 opacity-0 pointer-events-none' : 'max-h-[2000px] opacity-100'}`}>
                      {formRecipe.category === '中式點心' && formRecipe.subcategory !== '鳳梨酥' ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                          <SplitWeightEditor
                            label="⚖️ 分割後一個油皮重 (克)"
                            addLabel="新增不同顏色／重量的油皮"
                            namePlaceholder="名稱，例如：紫色油皮"
                            primaryWeight={formRecipe.crustWeight}
                            primaryName={formRecipe.crustWeightName}
                            extras={formRecipe.extraCrustWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, crustWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, crustWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraCrustWeights: list }))}
                          />
                          <SplitWeightEditor
                            label="🧈 分割後一個油酥重 (克)"
                            addLabel="新增不同顏色／重量的油酥"
                            namePlaceholder="名稱，例如：紫色油酥"
                            primaryWeight={formRecipe.oilPasteWeight}
                            primaryName={formRecipe.oilPasteWeightName}
                            extras={formRecipe.extraOilPasteWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, oilPasteWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, oilPasteWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraOilPasteWeights: list }))}
                          />
                          <SplitWeightEditor
                            label="🌰 分割後一個餡料重 (克)"
                            addLabel="新增不同重量的餡料"
                            namePlaceholder="名稱，例如：芋泥餡"
                            primaryWeight={formRecipe.fillingWeight}
                            primaryName={formRecipe.fillingWeightName}
                            extras={formRecipe.extraFillingWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, fillingWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, fillingWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraFillingWeights: list }))}
                          />
                        </div>
                      ) : formRecipe.subcategory === '鳳梨酥' ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                          <SplitWeightEditor
                            label="⚖️ 分割後一個麵團重量 (克)"
                            addLabel="新增不同重量的麵團"
                            namePlaceholder="名稱，例如：藍色麵團"
                            primaryWeight={formRecipe.doughWeight}
                            primaryName={formRecipe.doughWeightName}
                            extras={formRecipe.extraDoughWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, doughWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, doughWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraDoughWeights: list }))}
                          />
                          <SplitWeightEditor
                            label="🌰 分割後一個餡料重 (克)"
                            addLabel="新增不同重量的內餡"
                            namePlaceholder="名稱，例如：紅豆餡"
                            primaryWeight={formRecipe.fillingWeight}
                            primaryName={formRecipe.fillingWeightName}
                            extras={formRecipe.extraFillingWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, fillingWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, fillingWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraFillingWeights: list }))}
                          />
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                          <SplitWeightEditor
                            label="⚖️ 分割後一個麵團/糊重 (克)"
                            addLabel="新增不同重量的麵團"
                            namePlaceholder="名稱，例如：藍色麵團"
                            primaryWeight={formRecipe.doughWeight}
                            primaryName={formRecipe.doughWeightName}
                            extras={formRecipe.extraDoughWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, doughWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, doughWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraDoughWeights: list }))}
                          />
                          <SplitWeightEditor
                            label="🌰 分割後一個內餡重 (克)"
                            addLabel="新增不同重量的內餡"
                            namePlaceholder="名稱，例如：紅豆餡"
                            primaryWeight={formRecipe.fillingWeight}
                            primaryName={formRecipe.fillingWeightName}
                            extras={formRecipe.extraFillingWeights}
                            onPrimaryWeight={v => setFormRecipe(p => ({ ...p, fillingWeight: v }))}
                            onPrimaryName={v => setFormRecipe(p => ({ ...p, fillingWeightName: v }))}
                            onExtras={list => setFormRecipe(p => ({ ...p, extraFillingWeights: list }))}
                          />
                        </div>
                      )}
                    </div>

                    <div className="relative">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">🔢 製作份數</label>
                      <input type="number" value={formRecipe.quantity ?? ''} onChange={e => setFormRecipe(p => ({ ...p, quantity: e.target.value === '' ? undefined : Number(e.target.value) }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold" />
                    </div>
                  </div>


                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                    <div className="relative">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">老師分享日 📅</label>
                      <input type="date" value={formRecipe.sourceDate || ''} onChange={e => setFormRecipe(p => ({ ...p, sourceDate: e.target.value }))} className="w-full px-4 py-2.5 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold" />
                    </div>
                    <div className="relative">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">記錄日期 📝</label>
                      <input type="date" value={formRecipe.recordDate || ''} onChange={e => setFormRecipe(p => ({ ...p, recordDate: e.target.value }))} className="w-full px-4 py-2.5 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold" />
                    </div>
                  </div>

                  <div className={`transition-all duration-500 ease-in-out overflow-hidden ${(['餡料', '果醬', '抹醬/其他'].includes(formRecipe.category || '')) ? 'max-h-0 opacity-0 pointer-events-none' : 'max-h-[200px] opacity-100'}`}>
                    <div className="w-full">
                      <label className="block text-sm font-black text-slate-600 uppercase mb-1.5 ml-1">🍞 模具規格/烤盤</label>
                      <input type="text" value={formRecipe.moldName || ''} onChange={e => setFormRecipe(p => ({ ...p, moldName: e.target.value }))} className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold" placeholder="模具規格" />
                    </div>
                  </div>

                  <EquipmentEditor items={formRecipe.equipment} onChange={list => setFormRecipe(p => ({ ...p, equipment: list }))} />

                </div>

                {/* 職人新增：食譜來源與紀錄區塊 */}
                <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                  <h3 className="text-xs font-black text-slate-400 uppercase tracking-widest ml-1">食譜來源與紀錄</h3>
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-black text-slate-500 ml-1">📖 書名</label>
                      <input 
                        type="text" 
                        value={formRecipe.sourceName || ''} 
                        onChange={e => setFormRecipe(p => ({ ...p, sourceName: e.target.value }))} 
                        className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm focus:border-orange-200" 
                        placeholder="書名" 
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-black text-slate-500 ml-1">💻 線上課</label>
                      <input 
                        type="text" 
                        value={formRecipe.onlineCourse || ''} 
                        onChange={e => setFormRecipe(p => ({ ...p, onlineCourse: e.target.value }))} 
                        className="w-full px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm focus:border-orange-200" 
                        placeholder="線上課程" 
                      />
                    </div>
                    {/* 動態連結清單 */}
                    <div className="space-y-3">
                      {(formRecipe.sourceLinks || []).map((link, idx) => (
                        <div key={idx} className="p-4 bg-orange-50/30 rounded-2xl border border-orange-100 space-y-3 relative group animate-in fade-in zoom-in-95 duration-200">
                          <button 
                            type="button" 
                            onClick={() => triggerConfirm(() => setFormRecipe(p => ({ ...p, sourceLinks: (p.sourceLinks || []).filter((_, i) => i !== idx) })))}
                            className="absolute top-2 right-2 p-2 text-red-300 hover:text-red-500 transition-colors"
                          >
                            🗑️
                          </button>
                          <div className="space-y-1.5">
                            <label className="block text-[11px] font-black text-slate-500 ml-1">🏷️ 網址名稱</label>
                            <input 
                              type="text" 
                              value={link.name} 
                              onChange={e => {
                                const newLinks = [...(formRecipe.sourceLinks || [])];
                                newLinks[idx] = { ...newLinks[idx], name: e.target.value };
                                setFormRecipe(p => ({ ...p, sourceLinks: newLinks }));
                              }}
                              className="w-full px-4 py-3 rounded-xl bg-white border border-orange-100 outline-none text-sm focus:border-orange-200" 
                              placeholder="例如：FB影片、課程連結" 
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label className="block text-[11px] font-black text-slate-500 ml-1">🌐 網址連結</label>
                            <input 
                              type="text" 
                              value={link.url} 
                              onChange={e => {
                                const newLinks = [...(formRecipe.sourceLinks || [])];
                                newLinks[idx] = { ...newLinks[idx], url: e.target.value };
                                setFormRecipe(p => ({ ...p, sourceLinks: newLinks }));
                              }}
                              className="w-full px-4 py-3 rounded-xl bg-white border border-orange-100 outline-none text-sm focus:border-orange-200" 
                              placeholder="https://..." 
                            />
                          </div>
                        </div>
                      ))}
                      <button 
                        type="button" 
                        onClick={() => setFormRecipe(p => ({ ...p, sourceLinks: [...(p.sourceLinks || []), { name: '', url: '' }] }))}
                        className="w-full py-3 rounded-2xl border-2 border-dashed border-orange-100 text-orange-400 text-xs font-black hover:bg-orange-50 transition-colors flex items-center justify-center gap-2"
                      >
                        <span>＋ 新增其他連結</span>
                      </button>
                    </div>
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-black text-slate-500 ml-1">📖 頁碼</label>
                        <input 
                          type="text" 
                          value={formRecipe.sourcePage || ''} 
                          onChange={e => setFormRecipe(p => ({ ...p, sourcePage: e.target.value }))}
                          className="w-full h-14 px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm focus:border-orange-200" 
                          placeholder="書本或講義頁碼" 
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-black text-slate-500 ml-1">📝 心得備註</label>
                        <input 
                          type="text" 
                          value={formRecipe.sourceNote || ''} 
                          onChange={e => setFormRecipe(p => ({ ...p, sourceNote: e.target.value }))}
                          className="w-full h-14 px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-sm focus:border-orange-200" 
                          placeholder="製作心得或老師叮嚀" 
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-6">
                  <div className="w-full">
                    <label className="block text-[10px] font-black text-slate-400 uppercase mb-2 ml-1 flex items-center gap-2">
                      <Tag size={12} /> 心得標籤 (分類標記)
                    </label>
                    <div className="flex flex-wrap gap-3 mb-3">
                      {(formRecipe.tags || []).map((t, idx) => (
                        <span key={idx} className="bg-orange-50 text-orange-600 px-4 py-1.5 rounded-full text-xs font-black flex items-center gap-2 group border border-orange-100 shadow-sm animate-in zoom-in-95">
                          #{t}
                          <button onClick={() => setFormRecipe(prev => ({ ...prev, tags: prev.tags?.filter((_, i) => i !== idx) }))} className="hover:text-red-500 transition-colors bg-white/50 rounded-full w-4 h-4 flex items-center justify-center">✕</button>
                        </span>
                      ))}
                    </div>
                    <input 
                      type="text" 
                      value={tagInput}
                      onCompositionStart={() => setIsComposing(true)}
                      onCompositionEnd={() => setIsComposing(false)}
                      onChange={e => handleTagsInputChange(e.target.value)} 
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !isComposing) {
                          e.preventDefault();
                          addTag(tagInput);
                        }
                      }}
                      className="w-full px-4 py-4 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-base font-bold focus:bg-white focus:border-orange-200 transition-all placeholder:text-slate-300" 
                      placeholder="輸入標籤後按 Enter 或逗號分隔..." 
                    />
                  </div>
                  <div className="w-full flex gap-4">
                    <label className="flex-1 flex items-center justify-center gap-2 cursor-pointer bg-orange-50 px-3 py-1.5 rounded-xl border border-orange-100">
                      <input type="checkbox" checked={formRecipe.isBakingRecipe} onChange={(e) => setFormRecipe(prev => ({ ...prev, isBakingRecipe: e.target.checked }))} className="w-4 h-4 accent-orange-500" />
                      <span className="text-[10px] font-black text-orange-600 uppercase">烘焙百分比模式</span>
                    </label>
                    <label className="flex-1 flex items-center justify-center gap-2 cursor-pointer bg-orange-50 px-3 py-1.5 rounded-xl border border-orange-100">
                      <input type="checkbox" checked={formRecipe.isTried} onChange={(e) => setFormRecipe(prev => ({ ...prev, isTried: e.target.checked }))} className="w-4 h-4 accent-orange-500" />
                      <span className="text-[10px] font-black text-orange-600 uppercase">待嘗試</span>
                    </label>
                  </div>
                </div>


                <div className={`transition-all duration-500 ease-in-out overflow-hidden ${(['餡料', '果醬', '抹醬/其他'].includes(formRecipe.category || '')) ? 'max-h-0 opacity-0 pointer-events-none' : 'max-h-[5000px] opacity-100 mt-6'}`}>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  <div className="p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                    <div className="flex justify-between items-center">
                      <label className="text-xs font-black text-orange-600 uppercase tracking-widest">發酵時序</label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const result = mergeFermentationStages(formRecipe.fermentationStages, formRecipe.instructions, formRecipe.notes);
                            if (result.added > 0) {
                              setFormRecipe(prev => ({ ...prev, fermentationStages: result.stages }));
                              showToast(`已從步驟找到 ${result.added} 個發酵／鬆弛階段，放進發酵時序了`);
                            } else {
                              showToast('步驟裡沒有找到還沒加入的發酵或鬆弛（要寫時間，例如「最後發酵 50 分鐘」「鬆弛 15 分鐘」）');
                            }
                          }}
                          className="text-[10px] font-bold bg-orange-50 text-orange-600 border border-orange-200 px-3 py-1.5 rounded-lg active:scale-95 transition-all hover:bg-orange-100"
                        >🔍 從步驟找發酵／鬆弛</button>
                        <button type="button" onClick={() => setFormRecipe(prev => ({ ...prev, fermentationStages: [...(prev.fermentationStages || []), { name: '', time: '', temperature: '', humidity: '' }] }))} className="text-[10px] font-bold bg-[#E67E22] text-white px-3 py-1.5 rounded-lg shadow-sm active:scale-95 transition-all">＋新增階段</button>
                      </div>
                    </div>
                    <div className="space-y-6">
                      {formRecipe.fermentationStages?.map((stage, idx) => (
                        <div key={`edit-ferment-${idx}`} className="bg-white p-5 rounded-[28px] border border-orange-50 space-y-4 shadow-sm">
                          <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end border-b border-orange-50 pb-3 gap-2">
                            <div className="flex-grow w-full space-y-2 text-left">
                              <label className="block text-xs font-black text-slate-500 uppercase ml-1">階段名稱</label>
                              <input 
                                type="text" 
                                value={stage.name || ''} 
                                onChange={(e) => handleUpdateFermentationStage(idx, 'name', e.target.value)} 
                                className="w-full px-4 py-3 bg-orange-50/30 border border-orange-100 rounded-xl text-lg font-bold outline-none focus:border-orange-200 text-left" 
                                placeholder="例如：基本發酵" 
                              />
                            </div>
                            <button 
                              onClick={() => triggerConfirm(() => setFormRecipe(p => ({ ...p, fermentationStages: p.fermentationStages?.filter((_, i) => i !== idx) })))} 
                              className="text-red-300 hover:text-red-500 text-xs font-bold whitespace-nowrap flex-shrink-0 transition-colors pb-2 px-1"
                            >
                              移除
                            </button>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-[2fr_1fr_1fr] gap-4 sm:gap-6">
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">⏲️ 時間</label>
                              <div className="flex flex-row w-full">
                                <input 
                                  type="text" 
                                  value={stage.time || ''} 
                                  onChange={(e) => handleUpdateFermentationStage(idx, 'time', e.target.value)} 
                                  className="w-[65%] px-4 h-16 rounded-l-2xl rounded-r-none border border-r-0 border-orange-100 bg-orange-50/30 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                  placeholder="45" 
                                />
                                <select
                                  value={stage.timeUnit || '分鐘'}
                                  onChange={(e) => handleUpdateFermentationStage(idx, 'timeUnit', e.target.value as any)}
                                  className="w-[35%] h-16 rounded-r-2xl rounded-l-none border border-orange-100 bg-orange-50/30 outline-none text-lg font-bold text-slate-800 focus:border-orange-200 text-center appearance-none cursor-pointer"
                                >
                                  <option value="分鐘">分鐘</option>
                                  <option value="小時">小時</option>
                                </select>
                              </div>
                            </div>
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">🌡️ 溫度</label>
                              <input 
                                type="text" 
                                value={stage.temperature || ''} 
                                onChange={(e) => handleUpdateFermentationStage(idx, 'temperature', e.target.value)} 
                                className="w-full px-4 h-16 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                placeholder="°C" 
                              />
                            </div>
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">💧 濕度</label>
                              <input 
                                type="text" 
                                value={stage.humidity || ''} 
                                onChange={(e) => handleUpdateFermentationStage(idx, 'humidity', e.target.value)} 
                                className="w-full px-4 h-16 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                placeholder="%" 
                              />
                            </div>
                          </div>
                          <div className="space-y-2">
                            <label className="block text-xs font-black text-slate-500 uppercase ml-1">階段備註</label>
                            <textarea 
                              value={stage.note || ''} 
                              onChange={(e) => handleUpdateFermentationStage(idx, 'note', e.target.value)} 
                              className="w-full px-4 py-4 bg-[#F5E6D3] border border-orange-100 rounded-2xl text-base font-bold outline-none focus:border-orange-200 min-h-[80px] leading-relaxed" 
                              placeholder="例如：發酵至兩倍大" 
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                    <div className="flex justify-between items-center">
                      <label className="text-xs font-black text-orange-600 uppercase tracking-widest">烤溫設定</label>
                      <button type="button" onClick={() => setFormRecipe(prev => ({ ...prev, bakingStages: [...(prev.bakingStages || []), { name: `STAGE ${prev.bakingStages?.length ? prev.bakingStages.length + 1 : 1}`, topHeat: '', bottomHeat: '', time: '', note: '' }] }))} className="text-[10px] font-bold bg-[#E67E22] text-white px-3 py-1.5 rounded-lg shadow-sm active:scale-95 transition-all">＋新增階段</button>
                    </div>
                    <div className="space-y-6">
                      {formRecipe.bakingStages?.map((stage, idx) => (
                        <div key={`edit-bake-${idx}`} className="bg-white p-5 rounded-[28px] border border-orange-50 space-y-4 shadow-sm">
                          <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end border-b border-orange-50 pb-3 gap-2">
                            <div className="flex-grow w-full space-y-2 text-left">
                              <label className="block text-xs font-black text-slate-500 uppercase ml-1">階段名稱</label>
                              <input 
                                type="text" 
                                value={stage.name || ''} 
                                onChange={(e) => handleUpdateBakingStage(idx, 'name', e.target.value)} 
                                className="w-full lg:w-64 text-base font-black text-slate-700 uppercase tracking-widest bg-orange-50/50 px-4 py-3 rounded-2xl outline-none focus:border-orange-200 border border-transparent text-left" 
                                placeholder="例如：STAGE 1"
                              />
                            </div>
                            <button 
                              onClick={() => triggerConfirm(() => setFormRecipe(p => ({ ...p, bakingStages: p.bakingStages?.filter((_, i) => i !== idx) })))} 
                              className="text-red-300 hover:text-red-500 text-xs font-bold transition-colors pb-2 px-1"
                            >
                              移除
                            </button>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-[2fr_1fr_1fr] gap-4 sm:gap-6">
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">⏲️ 時間</label>
                              <div className="flex flex-row w-full">
                                <input 
                                  type="text" 
                                  value={stage.time || ''} 
                                  onChange={(e) => handleUpdateBakingStage(idx, 'time', e.target.value)} 
                                  className="w-[65%] px-4 h-16 rounded-l-2xl rounded-r-none border border-r-0 border-orange-100 bg-orange-50/30 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                  placeholder="15" 
                                />
                                <select
                                  value={stage.timeUnit || '分鐘'}
                                  onChange={(e) => handleUpdateBakingStage(idx, 'timeUnit', e.target.value as any)}
                                  className="w-[35%] h-16 rounded-r-2xl rounded-l-none border border-orange-100 bg-orange-50/30 outline-none text-lg font-bold text-slate-800 focus:border-orange-200 text-center appearance-none cursor-pointer"
                                >
                                  <option value="分鐘">分鐘</option>
                                  <option value="小時">小時</option>
                                </select>
                              </div>
                            </div>
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">🔥 上火</label>
                              <input 
                                type="text" 
                                value={stage.topHeat || ''} 
                                onChange={(e) => handleUpdateBakingStage(idx, 'topHeat', e.target.value)} 
                                className="w-full px-4 h-16 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                placeholder="°C" 
                              />
                            </div>
                            <div className="space-y-2">
                              <label className="block text-sm font-black text-slate-600 ml-1">🔥 下火</label>
                              <input 
                                type="text" 
                                value={stage.bottomHeat || ''} 
                                onChange={(e) => handleUpdateBakingStage(idx, 'bottomHeat', e.target.value)} 
                                className="w-full px-4 h-16 rounded-2xl bg-orange-50/30 border border-orange-100 outline-none text-xl font-bold text-slate-800 focus:border-orange-200 text-center" 
                                placeholder="°C" 
                              />
                            </div>
                          </div>
                          <div className="space-y-2">
                            <label className="block text-xs font-black text-slate-500 uppercase ml-1">階段備註</label>
                            <textarea 
                              value={stage.note || ''} 
                              onChange={(e) => handleUpdateBakingStage(idx, 'note', e.target.value)} 
                              className="w-full px-4 py-4 bg-[#F5E6D3] border border-orange-100 rounded-2xl text-base font-bold outline-none focus:border-orange-200 min-h-[80px] leading-relaxed" 
                              placeholder="例如：噴水、開氣門" 
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>


                <div className="space-y-6">
                   {currentOrder.map((sec, idx) => {
                      const onMove = (dir: 'up' | 'down') => moveSection(idx, dir);
                      if (sec === 'ingredients') return <IngredientList key={sec} items={formRecipe.ingredients || []} title="主麵團" fieldKey="ingredients" customTitleKey="mainSectionName" onMoveSection={onMove} sectionIndex={idx} totalSections={currentOrder.length} formRecipe={formRecipe} setFormRecipe={setFormRecipe} handleUpdateIngredient={handleUpdateIngredient} moveIngredient={moveIngredient} triggerConfirm={triggerConfirm} lastUsedUnit={lastUsedUnit} setLastUsedUnit={setLastUsedUnit} />;
                      if (sec === 'liquidStarterIngredients') return <IngredientList key={sec} items={formRecipe.liquidStarterIngredients || []} title="發酵種" fieldKey="liquidStarterIngredients" customTitleKey="liquidStarterName" onMoveSection={onMove} sectionIndex={idx} totalSections={currentOrder.length} formRecipe={formRecipe} setFormRecipe={setFormRecipe} handleUpdateIngredient={handleUpdateIngredient} moveIngredient={moveIngredient} triggerConfirm={triggerConfirm} lastUsedUnit={lastUsedUnit} setLastUsedUnit={setLastUsedUnit} />;
                      if (sec === 'fillingIngredients') return <IngredientList key={sec} items={formRecipe.fillingIngredients || []} title="內餡" fieldKey="fillingIngredients" customTitleKey="fillingSectionName" onMoveSection={onMove} sectionIndex={idx} totalSections={currentOrder.length} formRecipe={formRecipe} setFormRecipe={setFormRecipe} handleUpdateIngredient={handleUpdateIngredient} moveIngredient={moveIngredient} triggerConfirm={triggerConfirm} lastUsedUnit={lastUsedUnit} setLastUsedUnit={setLastUsedUnit} />;
                      if (sec === 'decorationIngredients') return <IngredientList key={sec} items={formRecipe.decorationIngredients || []} title="裝飾" fieldKey="decorationIngredients" customTitleKey="decorationSectionName" onMoveSection={onMove} sectionIndex={idx} totalSections={currentOrder.length} formRecipe={formRecipe} setFormRecipe={setFormRecipe} handleUpdateIngredient={handleUpdateIngredient} moveIngredient={moveIngredient} triggerConfirm={triggerConfirm} lastUsedUnit={lastUsedUnit} setLastUsedUnit={setLastUsedUnit} />;
                      if (sec === 'customSectionIngredients') return <IngredientList key={sec} items={formRecipe.customSectionIngredients || []} title="其他區塊" fieldKey="customSectionIngredients" customTitleKey="customSectionName" onMoveSection={onMove} sectionIndex={idx} totalSections={currentOrder.length} formRecipe={formRecipe} setFormRecipe={setFormRecipe} handleUpdateIngredient={handleUpdateIngredient} moveIngredient={moveIngredient} triggerConfirm={triggerConfirm} lastUsedUnit={lastUsedUnit} setLastUsedUnit={setLastUsedUnit} />;
                      return null;
                    })}
                </div>

                <div className="p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                  <div className="flex justify-between items-center">
                    <label className="text-xs font-black text-orange-600 uppercase tracking-widest">製作步驟 (做法)</label>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setFormRecipe(prev => ({ ...prev, instructions: [...(prev.instructions || []), '[SECTION]'] }))} className="text-[10px] font-bold bg-orange-50 text-orange-600 px-3 py-1.5 rounded-lg shadow-sm active:scale-95 transition-all border border-orange-100">＋加入分段</button>
                      <button type="button" onClick={() => setFormRecipe(prev => ({ ...prev, instructions: [...(prev.instructions || []), ''] }))} className="text-[10px] font-bold bg-[#E67E22] text-white px-3 py-1.5 rounded-lg shadow-sm active:scale-95 transition-all">＋新增步驟</button>
                    </div>
                  </div>
                  <div className="space-y-3">
                    {(() => {
                      let stepNumber = 0;
                      return (formRecipe.instructions || []).map((inst, idx) => {
                        const isHeader = inst.startsWith('[SECTION]');
                        const content = isHeader ? inst.replace('[SECTION]', '') : inst;
                        if (isHeader) stepNumber = 0;
                        else stepNumber++;
                        
                        return (
                          <div key={`inst-${idx}`} className={`flex gap-2 items-start group ${isHeader ? 'mt-6 mb-2' : ''}`}>
                            <div className="flex flex-col items-center gap-1 mt-1.5 shrink-0">
                              {!isHeader ? (
                                <span className="w-6 h-6 bg-orange-100 text-[#E67E22] font-black rounded-lg flex items-center justify-center text-[10px]">{stepNumber}</span>
                              ) : (
                                <span className="w-6 h-6 bg-orange-500 text-white font-black rounded-lg flex items-center justify-center text-[10px]">#</span>
                              )}
                              <div className="flex flex-col gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                                <button type="button" onClick={() => {
                                  if (idx === 0) return;
                                  const newInst = [...(formRecipe.instructions || [])];
                                  [newInst[idx], newInst[idx-1]] = [newInst[idx-1], newInst[idx]];
                                  setFormRecipe(p => ({ ...p, instructions: newInst }));
                                }} className="text-slate-300 hover:text-orange-400 text-[10px] p-0.5">▲</button>
                                <button type="button" onClick={() => {
                                  if (idx === (formRecipe.instructions || []).length - 1) return;
                                  const newInst = [...(formRecipe.instructions || [])];
                                  [newInst[idx], newInst[idx+1]] = [newInst[idx+1], newInst[idx]];
                                  setFormRecipe(p => ({ ...p, instructions: newInst }));
                                }} className="text-slate-300 hover:text-orange-400 text-[10px] p-0.5">▼</button>
                              </div>
                            </div>
                            
                            {isHeader ? (
                              <input 
                                type="text"
                                value={content}
                                onChange={(e) => {
                                  const newInst = [...(formRecipe.instructions || [])];
                                  newInst[idx] = '[SECTION]' + e.target.value;
                                  setFormRecipe(p => ({ ...p, instructions: newInst }));
                                }}
                                className="flex-grow px-4 py-2 bg-orange-50/50 border border-orange-100 rounded-xl text-xs font-black text-orange-700 placeholder:text-orange-300 focus:bg-white focus:ring-1 focus:ring-orange-200 transition-all"
                                placeholder="輸入分段名稱 (例如：焦糖、布丁液)..."
                              />
                            ) : (
                              <textarea 
                                value={content} 
                                onChange={(e) => { 
                                  const newInst = [...(formRecipe.instructions || [])]; 
                                  newInst[idx] = e.target.value; 
                                  setFormRecipe(p => ({ ...p, instructions: newInst })); 
                                }} 
                                className="flex-grow px-3 py-2 bg-slate-50 border border-slate-100 rounded-xl text-xs min-h-[60px] focus:bg-white focus:ring-1 focus:ring-orange-200 transition-all" 
                                placeholder={`步驟 ${stepNumber} 說明...`} 
                              />
                            )}
                            <button type="button" onClick={() => { triggerConfirm(() => { const newInst = (formRecipe.instructions || []).filter((_, i) => i !== idx); setFormRecipe(p => ({ ...p, instructions: newInst })); }); }} className="text-red-300 hover:text-red-500 mt-2 transition-colors shrink-0">🗑️</button>
                          </div>
                        );
                      });
                    })()}
                  </div>
                </div>

                <div className="p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                  <label className="text-xs font-black text-orange-600 uppercase tracking-widest ml-1">食譜簡介 (列表顯示)</label>
                  <textarea value={formRecipe.description || ''} onChange={(e) => setFormRecipe(p => ({ ...p, description: e.target.value }))} className="w-full px-4 py-4 bg-slate-50 border border-slate-100 rounded-2xl text-base font-bold min-h-[120px] focus:bg-white focus:ring-1 focus:ring-orange-200 transition-all placeholder:text-slate-300" placeholder="簡單介紹這份配方的特色..." />
                </div>
                <div className="p-6 bg-white rounded-[32px] border border-orange-50 shadow-sm space-y-4">
                  <label className="text-xs font-black text-orange-600 uppercase tracking-widest ml-1">📝 老師的小叮嚀</label>
                  <textarea value={formRecipe.notes || ''} onChange={(e) => setFormRecipe(p => ({ ...p, notes: e.target.value }))} className="w-full px-4 py-4 bg-slate-50 border border-slate-100 rounded-2xl text-base font-bold min-h-[180px] focus:bg-white focus:ring-1 focus:ring-orange-200 transition-all leading-relaxed placeholder:text-slate-300" placeholder="紀錄製作時的心得、建議改進之處..." />
                </div>
                <div id="save-recipe-btn" className="pt-6">
                  <button 
                    onClick={async () => { 
                      if (!formRecipe.title) return; 
                      if (view === AppView.EDIT && blockIfReadOnly()) return;

                      const recipeData = {
                        ...formRecipe,
                        equipment: normalizeEquipment(formRecipe.equipment),
                        uid: user?.uid || null,
                        author_id: user?.uid || null,
                        updatedAt: Date.now()
                      };

                      if (view === AppView.CREATE) {
                        // 檢查食譜數量限制 (非 Premium 用戶上限 10 份)
                        if (!isPremiumUser && recipes.length >= FREE_RECIPE_LIMIT) {
                          triggerUpgradePrompt(true, "您的食譜已達免費版上限 (10份)，升級 Premium 即可儲存更多美味配方！");
                          return;
                        }

                        const newId = 'rec-' + Date.now();
                        const newRecipe = { ...recipeData, id: newId, createdAt: Date.now(), uid: user?.uid, author_id: user?.uid } as Recipe;
                        
                        if (user) {
                          try {
                            await setDoc(doc(db, 'recipes', newId), newRecipe);
                          } catch (error) {
                            console.error("Error creating recipe:", error);
                            showToast(cloudSaveErrorMessage(error, "雲端儲存失敗，請稍後再試"));
                            return;
                          }
                        } else {
                          // 本地模式：直接更新狀態（會在 useEffect 中存入 localStorage）
                          setRecipes(prev => [newRecipe, ...prev]);
                        }
                      } else {
                        const updatedRecipe = recipeData as Recipe;
                        if (user) {
                          try {
                            await setDoc(doc(db, 'recipes', updatedRecipe.id), updatedRecipe);
                          } catch (error) {
                            console.error("Error updating recipe:", error);
                            showToast(cloudSaveErrorMessage(error, "雲端更新失敗，請稍後再試"));
                            return;
                          }
                        } else {
                          // 本地模式
                          setRecipes(prev => prev.map(r => r.id === updatedRecipe.id ? updatedRecipe : r));
                        }
                      }
                      
                      showToast("食譜儲存成功！");
                      setView(AppView.LIST);
                    }} 
                    className="w-full py-4 bg-[#E67E22] text-white rounded-3xl font-black text-lg shadow-lg active:scale-95"
                  >
                    儲存配方
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 右下角浮動按鈕：「？」說明在上、捲動按鈕在下，放在同一個欄位裡，任何螢幕都不會疊在一起 */}
          {(PAGE_HELP[view] || (showJumpBtn && (view === AppView.LIST || view === AppView.DETAIL || view === AppView.CREATE || view === AppView.EDIT || view === AppView.MANAGE_CATEGORIES))) && (
            <div className="fixed bottom-28 right-6 z-[1001] flex flex-col items-center gap-3 print:hidden">
              {PAGE_HELP[view] && (
                <button
                  onClick={() => setIsPageHelpOpen(true)}
                  className="w-12 h-12 bg-white text-[#E67E22] border-2 border-orange-200 rounded-full shadow-[0_6px_20px_rgb(230,126,34,0.25)] flex items-center justify-center text-2xl font-black transition-all active:scale-90 hover:bg-orange-50"
                  title="這頁怎麼用？"
                  aria-label="這頁怎麼用？"
                >
                  ?
                </button>
              )}
              {showJumpBtn && (view === AppView.LIST || view === AppView.DETAIL || view === AppView.CREATE || view === AppView.EDIT || view === AppView.MANAGE_CATEGORIES) && (
                <button 
                  onClick={() => {
                    if (isAtBottom) {
                      window.scrollTo({ top: 0, behavior: 'smooth' });
                    } else {
                      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
                    }
                  }}
                  className="w-14 h-14 bg-[#E67E22] text-white rounded-full shadow-[0_8px_30px_rgb(230,126,34,0.4)] flex items-center justify-center animate-in fade-in slide-in-from-bottom-4 transition-all active:scale-90 hover:bg-orange-600 group overflow-hidden"
                  title={isAtBottom ? "回到頂端" : "直達底部"}
                >
                  <div className={`transition-transform duration-500 ease-in-out ${isAtBottom ? 'rotate-180' : 'rotate-0'}`}>
                    <svg className="w-8 h-8 group-hover:translate-y-0.5 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M19 9l-7 7-7-7" />
                    </svg>
                  </div>
                </button>
              )}
            </div>
          )}

          {view === AppView.MANAGE_CATEGORIES && (
            <div className="max-w-2xl mx-auto bg-white p-8 rounded-[40px] shadow-sm border border-orange-50 animate-in zoom-in-95">
              <h2 className="text-xl font-black text-[#E67E22] mb-6">分類管理與排序</h2>
              <div className="flex gap-2 mb-8">
                <input type="text" value={newCatName || ''} onChange={(e) => setNewCatName(e.target.value)} className="flex-1 min-w-0 px-4 py-3 rounded-2xl bg-orange-50/30 border border-orange-50 outline-none text-sm focus:border-orange-200 transition-all" placeholder="增加新分類，例如：甜點、抹醬..." />
                <button 
                  onClick={() => { 
                    if(!newCatName.trim()) return; 
                    if(categories.find(c => c.name === newCatName.trim())) {
                      showToast("分類名稱已存在");
                      return;
                    }
                    const newId = 'cat-' + Date.now();
                    const updatedCats = [...categories, { id: newId, name: newCatName.trim(), order: categories.length }];
                    setCategories(updatedCats); 
                    syncCategoriesToCloud(updatedCats);
                    setNewCatName(''); 
                    showToast("分類新增成功！"); 
                  }} 
                  className="bg-[#E67E22] text-white px-5 py-2 rounded-2xl font-black text-sm shadow-md active:scale-95 shrink-0 whitespace-nowrap"
                >
                  新增
                </button>
              </div>
              <div className="space-y-4">
                {categories.map((cat, idx) => {
                  const recipeCount = recipes.filter(r => r.category === cat.name).length;
                  const isEditing = editingCatId === cat.id;

                  return (
                    <div key={cat.id} className="bg-orange-50/20 rounded-2xl border border-orange-100 shadow-sm transition-all hover:bg-orange-50/10 p-4">
                      <div className="flex items-center justify-between mb-4">
                        <div className="flex items-center gap-3 flex-grow pr-4">
                          <span className="text-[10px] font-black text-orange-300 w-4">#{idx + 1}</span>
                          {isEditing ? (
                            <input 
                              autoFocus
                              type="text"
                              value={editingCatValue}
                              onChange={(e) => setEditingCatValue(e.target.value)}
                              onBlur={() => renameCategory(cat.name, editingCatValue)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') renameCategory(cat.name, editingCatValue);
                                if (e.key === 'Escape') setEditingCatId(null);
                              }}
                              className="flex-grow px-2 py-1 bg-white border border-orange-300 rounded-lg text-sm font-bold outline-none"
                            />
                          ) : (
                            <div className="flex items-center gap-2 group">
                              <span className="font-black text-slate-700 text-sm">{cat.name}</span>
                              <span className="text-[10px] font-bold text-slate-400">({recipeCount})</span>
                              <button 
                                onClick={() => {
                                  setEditingCatId(cat.id);
                                  setEditingCatValue(cat.name);
                                }}
                                className="opacity-0 group-hover:opacity-100 p-1 text-slate-300 hover:text-orange-500 transition-all"
                              >
                                <Edit2 size={12} />
                              </button>
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="flex flex-col">
                            <button 
                              onClick={() => { 
                                const nc = [...categories]; 
                                [nc[idx], nc[idx-1]] = [nc[idx-1], nc[idx]]; 
                                const updatedCats = nc.map((c,i)=>({...c,order:i}));
                                setCategories(updatedCats); 
                                syncCategoriesToCloud(updatedCats);
                              }} 
                              disabled={idx === 0} 
                              className="p-1 px-2 text-[#E67E22] disabled:opacity-10 hover:bg-white rounded-md transition-all font-black text-lg"
                              title="上移"
                            >
                              ▲
                            </button>
                            <button 
                              onClick={() => { 
                                const nc = [...categories]; 
                                [nc[idx], nc[idx+1]] = [nc[idx+1], nc[idx]]; 
                                const updatedCats = nc.map((c,i)=>({...c,order:i}));
                                setCategories(updatedCats); 
                                syncCategoriesToCloud(updatedCats);
                              }} 
                              disabled={idx === categories.length-1} 
                              className="p-1 px-2 text-[#E67E22] disabled:opacity-10 hover:bg-white rounded-md transition-all font-black text-lg"
                              title="下移"
                            >
                              ▼
                            </button>
                          </div>
                          <button 
                            onClick={() => {
                              const hasRecipes = recipes.some(r => r.category === cat.name);
                              const confirmMsg = hasRecipes ? `「${cat.name}」分類下還有 ${recipeCount} 份食譜，確定要刪除嗎？` : null;
                              triggerConfirm(() => {
                                const updatedCats = categories.filter(c => c.id !== cat.id);
                                setCategories(updatedCats);
                                syncCategoriesToCloud(updatedCats);
                                showToast(`分類「${cat.name}」已刪除`);
                              }, confirmMsg);
                            }}
                            className="p-2 text-red-200 hover:text-red-500 hover:bg-red-50 rounded-xl transition-all"
                            title="刪除"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>

                      {/* 子分類管理區塊 */}
                      <div className="mt-4 pl-2 sm:pl-7 pt-4 border-t border-orange-100/30 space-y-3">
                        <div className="flex items-center gap-2 mb-2">
                          <input 
                            type="text" 
                            value={newSubCatInputs[cat.id] || ''} 
                            onChange={(e) => setNewSubCatInputs(prev => ({ ...prev, [cat.id]: e.target.value }))}
                            className="flex-1 min-w-0 px-4 py-3 bg-white border border-orange-100 rounded-2xl text-base font-bold outline-none focus:border-orange-300 transition-all" 
                            placeholder="新子分類名稱..." 
                          />
                          <button 
                            onClick={() => {
                              const input = newSubCatInputs[cat.id]?.trim();
                              if (!input) return;
                              const updatedCats = categories.map(c => {
                                if (c.id === cat.id) {
                                  const subs = c.subcategories || [];
                                  if (subs.find(s => s.name === input)) {
                                    showToast("子分類已存在");
                                    return c;
                                  }
                                  return {
                                    ...c,
                                    subcategories: [...subs, { id: 'sub-' + Date.now(), name: input, order: subs.length }]
                                  };
                                }
                                return c;
                              });
                              setCategories(updatedCats);
                              syncCategoriesToCloud(updatedCats);
                              setNewSubCatInputs(prev => ({ ...prev, [cat.id]: '' }));
                              showToast("子分類新增成功");
                            }}
                            className="px-4 sm:px-5 py-3 bg-orange-200 text-orange-700 rounded-2xl text-sm font-black hover:bg-orange-300 transition-all shrink-0 whitespace-nowrap"
                          >
                            新增
                          </button>
                        </div>
                        
                        {(cat.subcategories || []).sort((a,b) => a.order - b.order).map((sub, sIdx) => (
                          <div key={sub.id} className="flex items-center justify-between group/sub bg-white/70 px-4 py-3 rounded-2xl border border-orange-50 hover:border-orange-200 transition-all">
                            <span className="text-base font-bold text-slate-600">└ {sub.name}</span>
                            {/* 手機沒有滑鼠移上去的動作，所以按鈕一直顯示；電腦上滑過時顏色更明顯 */}
                            <div className="flex items-center gap-2 opacity-60 group-hover/sub:opacity-100 transition-opacity">
                              <button 
                                onClick={() => {
                                  const updatedCats = categories.map(c => {
                                    if (c.id === cat.id) {
                                      const subs = [...(c.subcategories || [])];
                                      if (sIdx > 0) {
                                         [subs[sIdx], subs[sIdx-1]] = [subs[sIdx-1], subs[sIdx]];
                                         return { ...c, subcategories: subs.map((s,i)=>({...s,order:i})) };
                                      }
                                    }
                                    return c;
                                  });
                                  setCategories(updatedCats);
                                  syncCategoriesToCloud(updatedCats);
                                }}
                                disabled={sIdx === 0}
                                className="text-sm w-8 h-8 rounded-lg text-orange-400 hover:text-orange-600 hover:bg-orange-50 disabled:opacity-0"
                              >
                                ▲
                              </button>
                              <button 
                                onClick={() => {
                                  const updatedCats = categories.map(c => {
                                    if (c.id === cat.id) {
                                      const subs = [...(c.subcategories || [])];
                                      if (sIdx < subs.length - 1) {
                                         [subs[sIdx], subs[sIdx+1]] = [subs[sIdx+1], subs[sIdx]];
                                         return { ...c, subcategories: subs.map((s,i)=>({...s,order:i})) };
                                      }
                                    }
                                    return c;
                                  });
                                  setCategories(updatedCats);
                                  syncCategoriesToCloud(updatedCats);
                                }}
                                disabled={sIdx === (cat.subcategories?.length || 0) - 1}
                                className="text-sm w-8 h-8 rounded-lg text-orange-400 hover:text-orange-600 hover:bg-orange-50 disabled:opacity-0"
                              >
                                ▼
                              </button>
                              <button 
                                onClick={() => {
                                  triggerConfirm(() => {
                                    const updatedCats = categories.map(c => {
                                      if (c.id === cat.id) {
                                        return { ...c, subcategories: (c.subcategories || []).filter(s => s.id !== sub.id) };
                                      }
                                      return c;
                                    });
                                    setCategories(updatedCats);
                                    syncCategoriesToCloud(updatedCats);
                                    showToast("子分類已移除");
                                  }, `確定要移除子分類「${sub.name}」嗎？`);
                                }}
                                className="text-base w-8 h-8 rounded-lg text-red-300 hover:text-red-500 hover:bg-red-50"
                              >
                                🗑️
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <button 
                onClick={() => setView(AppView.CREATE)} 
                className="w-full mt-10 py-4 bg-orange-50 text-orange-600 rounded-3xl font-black text-sm border border-orange-100 hover:bg-orange-100 transition-all active:scale-95"
              >
                返回建立頁面
              </button>
            </div>
          )}

          {view === AppView.ADMIN && isAdmin && (
            <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 no-print">
              <div className="flex justify-between items-center pb-4 border-b border-orange-100">
                <div className="flex items-center gap-3">
                  <span className="text-3xl">⚙️</span>
                  <h2 className="text-2xl font-black text-[#8B5E3C]">管理員專屬後台</h2>
                </div>
                <button 
                  onClick={() => setView(AppView.LIST)} 
                  className="px-4 py-2 bg-orange-100 text-[#8B5E3C] font-black rounded-xl text-sm transition-all hover:bg-orange-200 active:scale-95 border border-orange-200"
                >
                  返回首頁
                </button>
              </div>

              {/* 簡易統計面板 */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="bg-white p-6 rounded-3xl border border-orange-100/50 shadow-sm space-y-2">
                  <p className="text-xs font-black text-slate-400 uppercase tracking-widest">總註冊人數</p>
                  <p className="text-3xl font-black text-[#8B5E3C]">{adminUsers.length} <span className="text-xs font-bold text-slate-400">人</span></p>
                </div>
                <div className="bg-white p-6 rounded-3xl border border-orange-100/50 shadow-sm space-y-2">
                  <p className="text-xs font-black text-slate-400 uppercase tracking-widest">今日活躍人數 (24h)</p>
                  <p className="text-3xl font-black text-emerald-600">
                    {adminUsers.filter(u => {
                      const updated = u.updatedAt || u.createdAt || 0;
                      return (Date.now() - updated) < 24 * 60 * 60 * 1000;
                    }).length} <span className="text-xs font-bold text-slate-400">人</span>
                  </p>
                </div>
                <div className="bg-white p-6 rounded-3xl border border-orange-100/50 shadow-sm space-y-2">
                  <p className="text-xs font-black text-slate-400 uppercase tracking-widest">當月 AI 總調用量</p>
                  <p className="text-3xl font-black text-blue-600">
                    {adminUsers.reduce((sum, u) => sum + (u.aiUsage?.count || 0), 0)} <span className="text-xs font-bold text-slate-400">次</span>
                  </p>
                </div>
              </div>

              {/* 用戶列表與狀態監控 */}
              <div className="bg-white rounded-3xl border border-orange-100/50 shadow-sm overflow-hidden">
                <div className="p-6 border-b border-orange-50 bg-orange-50/10 flex justify-between items-center">
                  <h3 className="font-black text-slate-800 text-lg">用戶列表與方案設定</h3>
                  <button 
                    onClick={fetchAdminData}
                    className="px-3 py-1.5 bg-orange-50 hover:bg-orange-100 text-orange-600 text-xs font-bold rounded-xl transition-all"
                  >
                    🔄 重新整理
                  </button>
                </div>
                
                {adminLoading ? (
                  <div className="p-12 flex flex-col items-center justify-center gap-3">
                    <div className="w-8 h-8 border-4 border-orange-500 border-t-transparent rounded-full animate-spin"></div>
                    <p className="text-xs text-slate-400 font-bold">正在讀取用戶資料...</p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-orange-50/20 text-xs font-black text-slate-400 uppercase tracking-wider border-b border-orange-50">
                          <th className="p-4 pl-6">Email / UID</th>
                          <th className="p-4">註冊時間</th>
                          <th className="p-4">目前方案</th>
                          <th className="p-4">AI 解析量</th>
                          <th className="p-4 pr-6 text-right">權限調整</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-orange-50/30 text-sm">
                        {adminUsers.map(u => {
                          const m = getMembershipStatus(u, false);
                          const isTrial = m.isTrialActive;
                          const isVipUser = m.isPaidActive || m.isPermanentVip;
                          
                          let planLabel = '免費版';
                          let planClass = 'bg-slate-100 text-slate-600';
                          if (m.isPermanentVip) {
                            planLabel = '永久 VIP';
                            planClass = 'bg-emerald-100 text-emerald-700 font-bold';
                          } else if (m.isPaidActive && m.expiresAt) {
                            planLabel = `付費 VIP（${formatDateTW(m.expiresAt)} 到期）`;
                            planClass = 'bg-amber-100 text-amber-700 font-bold';
                          } else if (isTrial) {
                            planLabel = `試用中 (剩 ${m.trialDaysLeft} 天)`;
                            planClass = 'bg-orange-100 text-orange-700';
                          } else if (typeof u.subscriptionExpiresAt === 'number') {
                            planLabel = `已過期（${formatDateTW(u.subscriptionExpiresAt)}）`;
                            planClass = 'bg-slate-100 text-slate-500';
                          }

                          return (
                            <tr key={u.id} className="hover:bg-orange-50/10 transition-colors">
                              <td className="p-4 pl-6 font-bold text-slate-700">
                                <div>{u.email || '未提供 Email'}</div>
                                <div className="text-xs text-slate-500 font-mono mt-1 break-all" title="UID：這個帳號的專屬編號">UID：{u.id}</div>
                              </td>
                              <td className="p-4 text-xs text-slate-400">
                                {(() => {
                                  const rawCreated = u.createdAt || u.created_at || (u.trial_until ? u.trial_until - 15 * 24 * 60 * 60 * 1000 : null);
                                  if (rawCreated) {
                                    const dateObj = new Date(rawCreated);
                                    const year = dateObj.getFullYear();
                                    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
                                    const day = String(dateObj.getDate()).padStart(2, '0');
                                    const hours = String(dateObj.getHours()).padStart(2, '0');
                                    const minutes = String(dateObj.getMinutes()).padStart(2, '0');
                                    return `${year}/${month}/${day} ${hours}:${minutes}`;
                                  }
                                  return '(舊用戶) 2026/06/15';
                                })()}
                              </td>
                              <td className="p-4">
                                <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${planClass}`}>
                                  {planLabel}
                                </span>
                              </td>
                              <td className="p-4 font-mono font-black text-xs text-slate-500">
                                {u.aiUsage?.count || 0} / {isVipUser || isTrial ? AI_LIMITS.premiumMonthlyParse : AI_LIMITS.freeMonthlyParse}
                              </td>
                              <td className="p-4 pr-6 text-right space-x-2">
                                <button
                                  onClick={() => handleExtendVip(u.id, u.trial_until)}
                                  className="px-2.5 py-1 bg-orange-50 hover:bg-orange-100 text-orange-600 text-xs font-black rounded-lg transition-all active:scale-95 shadow-sm"
                                >
                                  +30天試用
                                </button>
                                <button
                                  onClick={() => handleSetPermanentVip(u.id)}
                                  className="px-2.5 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-600 text-xs font-black rounded-lg transition-all active:scale-95 shadow-sm"
                                >
                                  設為永久VIP
                                </button>
                                {(m.isPermanentVip || isTrial || isVipUser) && (
                                  <button
                                    onClick={() => handleResetToFree(u.id)}
                                    className="px-2.5 py-1 bg-red-50 hover:bg-red-100 text-red-500 text-xs font-black rounded-lg transition-all active:scale-95 shadow-sm"
                                  >
                                    取消 VIP
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {view === AppView.DETAIL && selectedRecipe && (
            <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 print-area">
              {/* 頂部併排對稱排版：左文字右圖片 */}
              <div className="flex flex-col sm:flex-row gap-6 sm:gap-10 items-stretch no-print">
                {/* 左側：配方標題與標籤 */}
                <div className="flex-1 flex flex-col justify-center space-y-4 py-4 sm:py-0">
                  <div className="flex flex-wrap gap-2">
                    <span className="px-3 py-1 bg-orange-50 text-orange-600 rounded-full text-[10px] font-extrabold uppercase tracking-widest border border-orange-100 shadow-sm">
                      {selectedRecipe.category}
                    </span>
                    {selectedRecipe.isTried && (
                      <span className="px-3 py-1 bg-orange-100 text-orange-600 text-[10px] font-extrabold rounded-full uppercase tracking-widest border border-orange-200 shadow-sm">
                        待嘗試
                      </span>
                    )}
                  </div>
                  
                  <h2 className="text-3xl sm:text-5xl font-black text-slate-800 leading-tight whitespace-pre-wrap">
                    {selectedRecipe.title}
                  </h2>

                  {selectedRecipe.description && (
                    <p className="text-base text-slate-500 font-medium leading-relaxed italic border-l-4 border-orange-100 pl-4 py-1">
                      {selectedRecipe.description}
                    </p>
                  )}

                  <div className="flex flex-wrap gap-2 pt-2">
                    {selectedRecipe.tags && selectedRecipe.tags.map((tag, idx) => (
                      <span key={idx} className="px-2 py-0.5 bg-slate-50 text-slate-400 rounded-lg text-[10px] font-bold border border-slate-100">
                        #{tag}
                      </span>
                    ))}
                  </div>

                  <div className="pt-4 flex flex-col gap-2">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-orange-50 flex items-center justify-center text-orange-400 border border-orange-100">
                        <UserIcon size={14} />
                      </div>
                      <p className="text-sm font-black text-slate-600">
                        師傅：{selectedRecipe.master}
                      </p>
                    </div>
                    {(selectedRecipe.shelfLife || selectedRecipe.totalDuration || selectedRecipe.recordDate || selectedRecipe.sourceDate) && (
                      <div className="flex flex-wrap gap-4 pt-1">
                        {selectedRecipe.shelfLife && (
                          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
                            <span>🕒 保鮮：{selectedRecipe.shelfLife}</span>
                          </div>
                        )}
                        {selectedRecipe.totalDuration && (
                          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
                            <span>⏱️ 總時：{formatTimeWithUnit(selectedRecipe.totalDuration)}</span>
                          </div>
                        )}
                        {selectedRecipe.recordDate && (
                          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
                            <span>📝 記錄日期：{selectedRecipe.recordDate}</span>
                          </div>
                        )}
                        {selectedRecipe.sourceDate && (
                          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400">
                            <span>📅 分享日期：{selectedRecipe.sourceDate}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* 右側：配方圖片 */}
                <div className="flex-1 min-h-[300px] sm:min-h-0">
                  <div className="relative h-full w-full aspect-video sm:aspect-square rounded-[32px] sm:rounded-[48px] overflow-hidden shadow-2xl border-4 border-white/50 group">
                    {selectedRecipe.imageUrl ? (
                      <button type="button" onClick={() => setViewerImage(selectedRecipe.imageUrl || null)} className="block w-full h-full cursor-zoom-in" aria-label="點開放大照片">
                        <img src={selectedRecipe.imageUrl} className="w-full h-full object-cover transition-transform duration-700 group-hover:scale-110" alt={selectedRecipe.title} />
                        <span className="absolute bottom-3 right-3 px-3 py-1.5 bg-black/50 text-white text-xs font-bold rounded-full backdrop-blur-sm">🔍 點開放大</span>
                      </button>
                    ) : <RecipeImagePlaceholder variant="large" />}
                  </div>
                  {viewerImage && <ImageViewer src={viewerImage} alt={selectedRecipe.title} onClose={() => setViewerImage(null)} />}
                </div>
              </div>

              {/* PDF 專用區塊 (螢幕上顯示為 no-print，但在列印時會顯示這個原本的佈局) */}
              <div className="hidden print:block space-y-4">
                {/* 列印照片：放在正方形範圍內，完整顯示不裁切（長方形照片會等比例縮小） */}
                {selectedRecipe.imageUrl && (
                  <div className="relative aspect-square flex items-center justify-center print-float-img">
                    <img src={selectedRecipe.imageUrl} className="max-w-full max-h-full object-contain rounded-2xl" alt={selectedRecipe.title} />
                  </div>
                )}
                <div className="space-y-2">
                  <h2 className="text-2xl font-black text-slate-800 leading-tight mb-2 whitespace-pre-wrap">{selectedRecipe.title}</h2>
                  <div className="flex flex-wrap gap-x-6 gap-y-2 text-base font-bold text-slate-500 print:text-[16px] print:text-slate-700 print:gap-x-12">
                    <span className="print:font-black">
                      分類：{selectedRecipe.category}
                      {selectedRecipe.subcategory && (
                        <span className="ml-1 text-orange-400">/ {selectedRecipe.subcategory}</span>
                      )}
                    </span>
                    <span className="print:font-black">師傅：{selectedRecipe.master}</span>
                    {selectedRecipe.shelfLife && <span className="print:font-black">保鮮：{selectedRecipe.shelfLife}</span>}
                    {selectedRecipe.totalDuration && <span className="print:font-black">總時：{formatTimeWithUnit(selectedRecipe.totalDuration)}</span>}
                    {selectedRecipe.recordDate && <span className="print:font-black">記錄日期：{selectedRecipe.recordDate}</span>}
                    {selectedRecipe.sourceDate && <span className="print:font-black">分享日期：{selectedRecipe.sourceDate}</span>}
                  </div>
                </div>
              </div>

              {/* 規格卡片區塊：在觀看模式最上方顯示 (在 PDF 中隱藏) */}
              {(selectedRecipe.doughWeight || selectedRecipe.fillingWeight || selectedRecipe.extraDoughWeights?.length || selectedRecipe.extraFillingWeights?.length || selectedRecipe.extraCrustWeights?.length || selectedRecipe.extraOilPasteWeights?.length || selectedRecipe.crustWeight || selectedRecipe.oilPasteWeight || selectedRecipe.moldName) && (
                <div className="space-y-4 print:hidden">
                  <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm flex flex-wrap gap-y-6 items-center justify-around text-center">
                    {(() => {
                      const weightItems = [];

                      const isPineappleCake = selectedRecipe.subcategory === '鳳梨酥';
                      if (selectedRecipe.category === '中式點心' && !isPineappleCake) {
                        // 中式點心模式的欄位 (非鳳梨酥)
                        getSplitWeightEntries(selectedRecipe, 'crust').forEach((w, wi) => {
                          weightItems.push(
                            <div key={`crust_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">⚖️ {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>油皮重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{w.weight}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(selectedRecipe, 'oilPaste').forEach((w, wi) => {
                          weightItems.push(
                            <div key={`oilPaste_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">🧈 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>油酥重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{w.weight}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(selectedRecipe, 'filling').forEach((w, wi) => {
                          weightItems.push(
                            <div key={`filling_pastry_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[160px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">🌰 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>餡料重 (克)</>}</div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">{w.weight}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span></div>
                            </div>
                          );
                        });
                        // 份數 (通常會有值)
                        weightItems.push(
                          <div key="quantity_pastry" className="flex-1 min-w-[80px] space-y-1.5">
                            <div className="text-xs font-black text-slate-400 uppercase">🔢 份數</div>
                            <div className="text-2xl font-black text-slate-700 tabular-nums">{selectedRecipe.quantity || 1}<span className="text-sm font-bold text-slate-400 ml-0.5">顆</span></div>
                          </div>
                        );
                      } else {
                        // 一般模式的欄位 / 鳳梨酥模式
                        getSplitWeightEntries(selectedRecipe, 'dough').forEach((w, wi) => {
                          weightItems.push(
                            <div key={`dt_dough_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[170px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">
                                ⚖️ {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>{isPineappleCake ? '麵團重量' : '麵團/糊重'} (克)</>}
                              </div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">
                                {w.weight}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span>
                              </div>
                            </div>
                          );
                        });
                        getSplitWeightEntries(selectedRecipe, 'filling').forEach((w, wi) => {
                          weightItems.push(
                            <div key={`dt_filling_${wi}`} className="flex-1 min-w-[140px] sm:min-w-[170px] space-y-2">
                              <div className="text-xs sm:text-sm font-black text-slate-400 uppercase leading-tight">
                                🌰 {w.name ? <>{w.name}<br/>分割重 (克)</> : <>分割後一個<br/>{isPineappleCake ? '餡料重' : '內餡重'} (克)</>}
                              </div>
                              <div className="text-2xl sm:text-3xl font-black text-slate-700 tabular-nums">
                                {w.weight}<span className="text-sm font-bold text-slate-400 ml-0.5">g</span>
                              </div>
                            </div>
                          );
                        });
                        // 製作份數
                        weightItems.push(
                          <div key="quantity_gen" className="flex-1 min-w-[100px] space-y-1.5">
                            <div className="text-xs font-black text-slate-400 uppercase">
                              🔢 {isPineappleCake ? '份數' : '製作份數'}
                            </div>
                            <div className="text-2xl font-black text-slate-700 tabular-nums">
                              {selectedRecipe.quantity || 1}
                              <span className="text-sm font-bold text-slate-400 ml-0.5">{isPineappleCake ? '顆' : '份'}</span>
                            </div>
                          </div>
                        );
                      }

                      // 渲染包含分隔線的結果
                      return weightItems.map((item, idx) => (
                        <React.Fragment key={idx}>
                          {item}
                          {idx < weightItems.length - 1 && (
                            <div className="w-px h-10 bg-orange-50 hidden sm:block" />
                          )}
                        </React.Fragment>
                      ));
                    })()}
                  </div>
                  {selectedRecipe.moldName && (
                    <div className="bg-white px-6 py-4 rounded-[32px] border border-orange-50 shadow-sm flex items-center justify-center gap-3">
                      <span className="text-xl">🍞</span>
                      <span className="text-xs font-black text-slate-400 uppercase">模具規格</span>
                      <div className="text-base font-black text-slate-700">{selectedRecipe.moldName}</div>
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-4">
                {/* PDF 專用：大型橫向規格資訊列 */}
                {(selectedRecipe.doughWeight || selectedRecipe.fillingWeight || selectedRecipe.extraDoughWeights?.length || selectedRecipe.extraFillingWeights?.length || selectedRecipe.extraCrustWeights?.length || selectedRecipe.extraOilPasteWeights?.length || selectedRecipe.crustWeight || selectedRecipe.oilPasteWeight || selectedRecipe.moldName) && (
                  <div className="hidden print:flex items-center justify-around bg-orange-50/20 border border-orange-100 p-4 rounded-2xl gap-4 my-4">
                    {(() => {
                      const pdfSpecs = [];
                      const isPineappleCake = selectedRecipe.subcategory === '鳳梨酥';
                      if (selectedRecipe.category === '中式點心' && !isPineappleCake) {
                        getSplitWeightEntries(selectedRecipe, 'crust').forEach((w, wi) => pdfSpecs.push(<div key={`cr_${wi}`} className="flex items-center gap-2 text-base font-black text-slate-800">⚖️ {w.name || '油皮'}：{w.weight}g</div>));
                        getSplitWeightEntries(selectedRecipe, 'oilPaste').forEach((w, wi) => pdfSpecs.push(<div key={`op_${wi}`} className="flex items-center gap-2 text-base font-black text-slate-800">🧈 {w.name || '油酥'}：{w.weight}g</div>));
                        getSplitWeightEntries(selectedRecipe, 'filling').forEach((w, wi) => pdfSpecs.push(<div key={`fi_${wi}`} className="flex items-center gap-2 text-base font-black text-slate-800">🌰 {w.name || '內餡'}：{w.weight}g</div>));
                        pdfSpecs.push(<div key="qt" className="flex items-center gap-2 text-base font-black text-slate-800">🔢 份數：{selectedRecipe.quantity || 1}顆</div>);
                      } else {
                        getSplitWeightEntries(selectedRecipe, 'dough').forEach((w, wi) => pdfSpecs.push(<div key={`dw_${wi}`} className="flex items-center gap-2 text-base font-black text-slate-800">⚖️ {w.name || (isPineappleCake ? '麵團' : '分割重量')}：{w.weight}g</div>));
                        getSplitWeightEntries(selectedRecipe, 'filling').forEach((w, wi) => pdfSpecs.push(<div key={`fi_${wi}`} className="flex items-center gap-2 text-base font-black text-slate-800">🌰 {w.name || (isPineappleCake ? '內餡' : '內餡重量')}：{w.weight}g</div>));
                        pdfSpecs.push(<div key="qt" className="flex items-center gap-2 text-base font-black text-slate-800">🔢 {isPineappleCake ? '份數' : '製作份數'}：{selectedRecipe.quantity || 1}{isPineappleCake ? '顆' : '份'}</div>);
                      }
                      if (selectedRecipe.moldName) pdfSpecs.push(<div key="mn" className="flex items-center gap-2 text-base font-black text-slate-800">🍞 模具：{selectedRecipe.moldName}</div>);
                      
                      return pdfSpecs.map((spec, i) => (
                        <React.Fragment key={i}>
                          {spec}
                          {i < pdfSpecs.length - 1 && <div className="w-px h-6 bg-orange-200" />}
                        </React.Fragment>
                      ));
                    })()}
                  </div>
                )}

                {/* 所需器具：畫面上可以勾選，列印時是方框清單 */}
                {selectedRecipe.equipment && selectedRecipe.equipment.filter(e => e.trim()).length > 0 && (() => {
                  const items = selectedRecipe.equipment.filter(e => e.trim());
                  const doneCount = items.filter(name => checkedEquipment.includes(name)).length;
                  return (
                    <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-4 print:rounded-2xl print:border-slate-200 print:p-4 print:break-inside-avoid">
                      <div className="flex items-center justify-between gap-2 ml-1">
                        <h3 className="text-xs font-black text-orange-600 uppercase tracking-widest">🧰 所需器具</h3>
                        <span className="text-[11px] font-bold text-slate-400 print:hidden">{doneCount === items.length ? '✅ 都準備好了！' : `已準備 ${doneCount} / ${items.length}，點一下打勾`}</span>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {items.map(name => {
                          const done = checkedEquipment.includes(name);
                          return (
                            <button
                              key={name}
                              type="button"
                              onClick={() => setCheckedEquipment(prev => done ? prev.filter(n => n !== name) : [...prev, name])}
                              className={`flex items-center gap-2 px-3.5 py-2 rounded-2xl border text-sm font-bold transition-all active:scale-95 print:bg-white print:border-slate-300 print:text-slate-800 print:no-underline ${done ? 'bg-green-50 border-green-200 text-green-700 line-through' : 'bg-orange-50/40 border-orange-100 text-slate-700 hover:border-orange-300'}`}
                            >
                              <span className={`w-4 h-4 rounded border flex items-center justify-center text-[10px] shrink-0 print:bg-white print:border-slate-500 ${done ? 'bg-green-500 border-green-500 text-white' : 'bg-white border-slate-300'}`}>
                                <span className="print:hidden">{done ? '✓' : ''}</span>
                              </span>
                              {name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* 食譜出處區塊 */}
                {(selectedRecipe.sourceName || selectedRecipe.onlineCourse || selectedRecipe.sourceUrl || (selectedRecipe.sourceLinks && selectedRecipe.sourceLinks.length > 0) || selectedRecipe.sourceNote) && (
                  <div className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm space-y-4 print:rounded-2xl print:border-slate-200">
                    <h3 className="text-xs font-black text-orange-600 uppercase tracking-widest ml-1">食譜出處</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {selectedRecipe.sourceName && (
                        <div className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50">
                          <span className="text-lg">📖</span>
                          <div className="flex flex-col">
                            <span className="text-[10px] font-black text-slate-400 uppercase">書名</span>
                            <span className="text-sm font-bold text-slate-700">{selectedRecipe.sourceName}</span>
                          </div>
                        </div>
                      )}
                      {selectedRecipe.onlineCourse && (
                        <div className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50">
                          <span className="text-lg">💻</span>
                          <div className="flex flex-col">
                            <span className="text-[10px] font-black text-slate-400 uppercase">線上課</span>
                            <span className="text-sm font-bold text-slate-700">{selectedRecipe.onlineCourse}</span>
                          </div>
                        </div>
                      )}
                      {/* 舊有單一連結相容 */}
                      {selectedRecipe.sourceUrl && (
                        <div className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50 sm:col-span-2">
                          <span className="text-lg">🌐</span>
                          <div className="flex flex-col min-w-0 flex-1">
                            <span className="text-[10px] font-black text-slate-400 uppercase print:text-sm print:text-slate-500">出處網址</span>
                            <div className="overflow-x-auto scrollbar-hide print:overflow-visible print:break-all">
                              {selectedRecipe.sourceUrl.startsWith('http') ? (
                                <a href={selectedRecipe.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-sm font-bold text-blue-600 hover:underline whitespace-nowrap print:text-[16px] print:font-black print:whitespace-pre-wrap print:break-all print:block print:mt-1">
                                  {selectedRecipe.sourceUrl}
                                </a>
                              ) : (
                                <span className="text-sm font-bold text-slate-700 whitespace-nowrap print:text-[16px] print:font-black print:whitespace-pre-wrap print:break-all print:block print:mt-1">{selectedRecipe.sourceUrl}</span>
                              )}
                            </div>
                          </div>
                          {selectedRecipe.sourceUrl.startsWith('http') && (
                            <div className="shrink-0 ml-auto p-1 bg-white rounded-xl border border-orange-100/50 shadow-sm print:shadow-none">
                              <QRCodeCanvas 
                                value={selectedRecipe.sourceUrl} 
                                size={96} 
                                style={{ display: 'block' }} 
                                level="H"
                                includeMargin={true}
                                fgColor="#000000"
                                bgColor="#FFFFFF"
                              />
                            </div>
                          )}
                        </div>
                      )}
                      {/* 動態連結清單 */}
                      {(selectedRecipe.sourceLinks || []).map((link, idx) => (
                        <div key={idx} className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50 sm:col-span-2">
                          <span className="text-lg">🔗</span>
                          <div className="flex flex-col min-w-0 flex-1">
                            <span className="text-[10px] font-black text-slate-400 uppercase print:text-sm print:text-slate-500">參考連結</span>
                            <div className="overflow-x-auto scrollbar-hide print:overflow-visible print:break-all">
                              <a href={link.url} target="_blank" rel="noopener noreferrer" className="text-sm font-bold text-blue-600 hover:underline whitespace-nowrap print:text-[16px] print:font-black print:whitespace-pre-wrap print:break-all print:block print:mt-1">
                                {link.name || '點擊前往'}
                              </a>
                            </div>
                          </div>
                          {link.url && link.url.startsWith('http') && (
                            <div className="shrink-0 ml-auto p-1 bg-white rounded-xl border border-orange-100/50 shadow-sm print:shadow-none">
                              <QRCodeCanvas 
                                value={link.url} 
                                size={96} 
                                style={{ display: 'block' }} 
                                level="H"
                                includeMargin={true}
                                fgColor="#000000"
                                bgColor="#FFFFFF"
                              />
                            </div>
                          )}
                        </div>
                      ))}
                      {selectedRecipe.sourcePage && (
                        <div className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50">
                          <span className="text-lg">📖</span>
                          <div className="flex flex-col">
                            <span className="text-[10px] font-black text-slate-400 uppercase">頁碼</span>
                            <span className="text-sm font-bold text-slate-700">{selectedRecipe.sourcePage}</span>
                          </div>
                        </div>
                      )}
                      {selectedRecipe.sourceNote && (
                        <div className="flex items-center gap-3 p-3 bg-orange-50/30 rounded-2xl border border-orange-50">
                          <span className="text-lg">📝</span>
                          <div className="flex flex-col">
                            <span className="text-[10px] font-black text-slate-400 uppercase">心得備註</span>
                            <span className="text-sm font-bold text-slate-700 whitespace-pre-wrap">{selectedRecipe.sourceNote}</span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
              
              <div className="flex flex-col gap-12 print:gap-6">
                <div className="print:p-0">
                  <div className="flex items-center justify-between mb-8 px-2 print:mb-4">
                    <h3 className="text-xl font-black text-slate-800 flex items-center gap-3 print:text-base">
                      <span className="w-2 h-8 bg-orange-500 rounded-full"></span>
                      食材配方
                    </h3>
                  </div>
                  <div className="space-y-6 max-w-3xl mx-auto print:space-y-0 print:flex print:flex-wrap print:gap-4">
                    {selectedRecipe.sectionsOrder?.map(secKey => {
                        const commonProps = {
                          isBaking: selectedRecipe.isBakingRecipe,
                          showPercentage: true
                        };
                        if (secKey === 'ingredients') return <DisplayIngredientSection key={secKey} ingredients={selectedRecipe.ingredients} title={selectedRecipe.mainSectionName || "主麵團"} {...commonProps} />;
                        if (secKey === 'liquidStarterIngredients') return <DisplayIngredientSection key={secKey} ingredients={selectedRecipe.liquidStarterIngredients || []} title={selectedRecipe.liquidStarterName || "發酵種"} {...commonProps} />;
                        if (secKey === 'fillingIngredients') return <DisplayIngredientSection key={secKey} ingredients={selectedRecipe.fillingIngredients || []} title={selectedRecipe.fillingSectionName || "內餡"} {...commonProps} />;
                        if (secKey === 'decorationIngredients') return <DisplayIngredientSection key={secKey} ingredients={selectedRecipe.decorationIngredients || []} title={selectedRecipe.decorationSectionName || "裝飾 / 表面"} {...commonProps} />;
                        if (secKey === 'customSectionIngredients') return <DisplayIngredientSection key={secKey} ingredients={selectedRecipe.customSectionIngredients || []} title={selectedRecipe.customSectionName || "其他區塊"} {...commonProps} />;
                        return null;
                    })}
                  </div>
                </div>

                {(() => {
                  const hasFermentation = selectedRecipe.fermentationStages?.some(s => s.name || s.time || s.temperature || s.humidity);
                  const hasBaking = selectedRecipe.bakingStages?.some(s => s.name || s.time || s.topHeat || s.bottomHeat || s.note);

                  if (!hasFermentation && !hasBaking) return null;

                  return (
                    <div className="bg-white p-8 rounded-[40px] border-2 border-orange-50 shadow-sm print:rounded-2xl print:border-slate-200 print:p-2 print:mb-2 max-w-3xl mx-auto w-full">
                      <h3 className="text-xl font-black text-slate-800 mb-8 flex items-center gap-3 px-2 print:text-base print:mb-4">
                        <span className="w-2 h-8 bg-orange-500 rounded-full"></span>
                        發酵與烤焙
                      </h3>
                      {hasFermentation && (
                        <div className="mb-10 print:mb-4">
                          <h4 className="text-base font-black text-orange-500 uppercase tracking-widest mb-4 ml-1 print:text-black print:mb-2 text-left">發酵時序</h4>
                          
                          {/* 列印專用表格 */}
                          <table className="hidden print:table print-table mb-4">
                            <thead>
                              <tr>
                                <th>階段名稱</th>
                                <th>時間</th>
                                <th>溫度</th>
                                <th>濕度</th>
                                <th>備註</th>
                              </tr>
                            </thead>
                            <tbody>
                              {selectedRecipe.fermentationStages?.map((stage, idx) => (
                                <tr key={idx}>
                                  <td>{stage.name || `階段 ${idx+1}`}</td>
                                  <td>{formatTimeWithUnit(stage.time, stage.timeUnit)}</td>
                                  <td>{stage.temperature ? `${stage.temperature}°C` : '--'}</td>
                                  <td>{stage.humidity ? `${stage.humidity}%` : '--'}</td>
                                  <td>{stage.note || '--'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>

                          {/* 螢幕顯示卡片 */}
                          <div className="space-y-4 print:hidden">
                            {selectedRecipe.fermentationStages?.map((stage, idx) => (
                              <div key={idx} className="flex flex-col p-6 bg-orange-50/20 rounded-3xl border border-orange-50 gap-y-2">
                                <div className="text-xl font-black text-slate-800 text-left mb-2 lg:mb-0">{stage.name || `階段 ${idx+1}`}</div>
                                <div className="grid grid-cols-1 lg:grid-cols-3 gap-2 text-lg lg:text-xl font-black text-[#E67E22] tabular-nums border-t border-orange-100/50 pt-5">
                                  <div className="flex flex-col items-center gap-2"><span className="text-xs lg:text-sm text-slate-400 font-bold uppercase">時間</span><div className="flex items-center gap-1.5 whitespace-nowrap tracking-tighter">⏲️ {formatTimeWithUnit(stage.time, stage.timeUnit)}</div></div>
                                  <div className="flex flex-col items-center gap-2 border-y lg:border-y-0 lg:border-x border-orange-100/50 py-4 lg:py-0"><span className="text-xs lg:text-sm text-slate-400 font-bold uppercase">溫度</span><div className="flex items-center gap-1.5">🌡️ {stage.temperature ? `${stage.temperature}°` : '--'}</div></div>
                                  <div className="flex flex-col items-center gap-2"><span className="text-xs lg:text-sm text-slate-400 font-bold uppercase">濕度</span><div className="flex items-center gap-1.5">💧 {stage.humidity ? `${stage.humidity}%` : '--'}</div></div>
                                </div>
                                {stage.note && (
                                  <div className="mt-4 p-4 bg-[#F5E6D3] rounded-2xl text-base font-bold text-slate-700 whitespace-pre-wrap leading-relaxed border border-orange-100/50">
                                    {stage.note}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {hasBaking && (
                        <div className="mb-8 print:mb-2">
                          <h4 className="text-base font-black text-orange-500 uppercase tracking-widest mb-4 ml-1 print:text-black print:mb-1 text-left">烤焙參數</h4>
                          
                          {/* 列印專用表格 */}
                          <table className="hidden print:table print-table mb-2">
                            <thead>
                              <tr>
                                <th>烤焙階段</th>
                                <th>時間</th>
                                <th>上火</th>
                                <th>下火</th>
                                <th>備註</th>
                              </tr>
                            </thead>
                            <tbody>
                              {selectedRecipe.bakingStages?.map((stage, idx) => (
                                <tr key={idx}>
                                  <td>{stage.name || `階段 ${idx+1}`}</td>
                                  <td>{formatTimeWithUnit(stage.time, stage.timeUnit)}</td>
                                  <td>{stage.topHeat}°C</td>
                                  <td>{stage.bottomHeat}°C</td>
                                  <td>{stage.note || '--'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>

                          {/* 螢幕顯示卡片 */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 print:hidden">
                            {selectedRecipe.bakingStages?.map((stage, idx) => (
                              <div key={idx} className="bg-white p-6 rounded-[32px] border border-orange-50 shadow-sm relative overflow-hidden">
                                <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-2 lg:gap-4 mb-8">
                                  <span className="text-lg font-black text-slate-800 uppercase tracking-wide text-left w-full lg:w-auto">{stage.name || `STAGE ${idx+1}`}</span>
                                  <span className="text-lg lg:text-xl font-black text-[#E67E22] bg-orange-50 px-5 py-2 rounded-2xl flex items-center justify-center gap-2 shrink-0 w-full lg:w-auto">
                                    <span>⏲️</span>
                                    <span className="whitespace-nowrap tracking-tighter">{formatTimeWithUnit(stage.time, stage.timeUnit)}</span>
                                  </span>
                                </div>
                                <div className="flex flex-col lg:flex-row justify-around text-center items-center py-2 gap-8 lg:gap-0">
                                  <div className="flex-1 w-full"><div className="text-sm text-slate-400 font-bold uppercase mb-3">上火</div><div className="text-4xl font-black text-slate-800 tabular-nums">{stage.topHeat}<span className="text-lg opacity-60 ml-1">°C</span></div></div>
                                  <div className="w-full h-px lg:w-px lg:h-16 bg-orange-100" />
                                  <div className="flex-1 w-full"><div className="text-sm text-slate-400 font-bold uppercase mb-3">下火</div><div className="text-4xl font-black text-slate-800 tabular-nums">{stage.bottomHeat}<span className="text-lg opacity-60 ml-1">°C</span></div></div>
                                </div>
                                {stage.note && (
                                  <div className="mt-8 p-5 bg-[#F5E6D3] rounded-2xl text-base font-bold text-slate-700 whitespace-pre-wrap leading-relaxed border border-orange-100/50">
                                    {stage.note}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="bg-white p-8 rounded-[40px] border-2 border-orange-50 shadow-sm print:rounded-2xl print:border-slate-200 print:p-2 print:space-y-1">
                  <div className="flex justify-between items-center mb-8 print:mb-4">
                    <h3 className="text-xl font-black text-slate-800 flex items-center gap-3 px-2 print:text-base">
                      <span className="w-2 h-8 bg-orange-500 rounded-full"></span>
                      製作步驟
                    </h3>
                    {selectedRecipe && (completedSteps[selectedRecipe.id] || []).length > 0 && (
                      <button 
                        onClick={() => triggerConfirm(() => resetProgress(selectedRecipe.id), "確認重置進度？", "這將會取消所有已勾選的製作步驟。", "確定重置")}
                        className="text-sm font-black text-orange-600 bg-orange-50 px-5 py-2.5 rounded-2xl border border-orange-100 shadow-sm hover:bg-orange-100 hover:text-orange-700 transition-all active:scale-95 flex items-center gap-2 print:hidden"
                      >
                        <span>🔄</span>
                        <span>重置進度</span>
                      </button>
                    )}
                  </div>
                  <div className="space-y-8 print:space-y-1 print-steps-compact">
                    {(() => {
                      let stepNumber = 0;
                      const currentCompleted = selectedRecipe ? (completedSteps[selectedRecipe.id] || []) : [];
                      
                      return (selectedRecipe.instructions || []).map((inst, idx) => {
                        const isHeader = inst.startsWith('[SECTION]');
                        const content = isHeader ? inst.replace('[SECTION]', '') : inst;
                        const isCompleted = currentCompleted.includes(idx);
                        
                        if (isHeader) {
                          stepNumber = 0;
                          return (
                            <div key={idx} className="pt-8 pb-2 border-b-2 border-orange-100 mb-6 print:pt-4 print:pb-1">
                              <h4 className="text-lg font-black text-orange-600 flex items-center gap-2 print:text-base">
                                <span className="w-1.5 h-6 bg-orange-400 rounded-full"></span>
                                {content || '未命名分段'}
                              </h4>
                            </div>
                          );
                        }

                        stepNumber++;
                        return (
                          <div key={idx} className="flex gap-4 sm:gap-6 items-start group print:gap-2 print:mb-2">
                            <div className="flex items-center gap-2 sm:gap-3 shrink-0 print:gap-1">
                              <button 
                                onClick={() => selectedRecipe && toggleStepCompleted(selectedRecipe.id, idx)}
                                className={`w-6 h-6 sm:w-8 sm:h-8 rounded-full border-2 flex items-center justify-center transition-all active:scale-90 print:hidden ${
                                  isCompleted 
                                    ? 'bg-orange-500 border-orange-500 text-white' 
                                    : 'bg-white border-orange-200 text-transparent hover:border-orange-400'
                                }`}
                              >
                                <svg className="w-3 h-3 sm:w-4 sm:h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="4" d="M5 13l4 4L19 7" />
                                </svg>
                              </button>
                              <span className={`flex-shrink-0 w-8 h-8 sm:w-10 sm:h-10 font-black rounded-2xl flex items-center justify-center text-sm sm:text-base shadow-sm border transition-all print:w-6 print:h-6 print:text-xs print:rounded-lg ${
                                isCompleted 
                                  ? 'bg-slate-100 text-slate-400 border-slate-200' 
                                  : 'bg-orange-50 text-[#E67E22] border-orange-100 group-hover:bg-orange-500 group-hover:text-white print:bg-white print:text-black print:border-slate-200'
                              }`}>
                                {stepNumber}
                              </span>
                            </div>
                            <div className="flex-grow pt-1.5 sm:pt-2 print:pt-0">
                              <p className={`text-base leading-relaxed font-bold tracking-wide transition-all whitespace-pre-wrap print:text-sm print:font-normal print:leading-tight ${
                                isCompleted ? 'text-slate-400 line-through decoration-slate-300 print:text-slate-400 print:no-underline' : 'text-slate-700'
                              }`}>
                                {content}
                              </p>
                            </div>
                          </div>
                        );
                      });
                    })()}
                  </div>
                </div>
                
                {selectedRecipe.notes && (
                  <div className="bg-yellow-50/50 p-8 rounded-[40px] border-2 border-yellow-100 shadow-sm relative overflow-hidden print:rounded-2xl print:border-slate-200 print:p-2 print:bg-white print:mb-2 text-balance">
                    <h3 className="text-xl font-black text-yellow-700 mb-6 flex items-center gap-3 px-2 print:text-base print:text-black">
                      <span className="w-2 h-8 bg-yellow-500 rounded-full"></span>
                      📝 老師的小叮嚀
                    </h3>
                    <p className="text-base text-slate-700 leading-relaxed font-bold tracking-wide whitespace-pre-wrap px-2 print:text-sm">{selectedRecipe.notes}</p>
                  </div>
                )}

                {/* 關聯食譜區塊 (詳情頁面) */}
                <RelatedRecipesSection 
                  currentRecipe={selectedRecipe} 
                  allRecipes={recipes}
                  onLink={handleLinkRecipe}
                  onUnlink={handleUnlinkRecipe}
                  onJump={(r) => { 
                    setSelectedRecipe(r); 
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                />

                <div className="bg-white p-8 rounded-[40px] border-2 border-orange-50 shadow-sm space-y-8 print:rounded-2xl print:border-slate-200 print:p-2 print:space-y-1 print:mb-2">
                    <div className="flex justify-between items-center px-2">
                      <h3 className="text-xl font-black text-slate-800 flex items-center gap-3 print:text-base">
                        <span className="w-2 h-8 bg-orange-500 rounded-full"></span>
                        🕒 實作紀錄日記
                      </h3>
                      <button onClick={() => setIsAddingLog(!isAddingLog)} className="px-5 py-2 bg-orange-50 text-orange-600 rounded-full text-xs font-black border border-orange-100 no-print hover:bg-orange-100 transition-all">{isAddingLog ? '取消新增' : '+ 新增紀錄'}</button>
                    </div>
                    {isAddingLog && (
                      <div className="p-8 bg-orange-50/30 rounded-[32px] border border-orange-100 space-y-5 animate-in fade-in zoom-in-95 no-print">
                        <div className="grid grid-cols-2 gap-4">
                          <div className="space-y-1"><label className="text-[10px] font-black text-orange-400 uppercase">製作日期</label><input type="date" value={newLog.date || ''} onChange={e => setNewLog(p => ({...p, date: e.target.value}))} className="w-full px-3 py-2 bg-white rounded-xl border border-orange-100 outline-none text-sm" /></div>
                          <div className="space-y-1"><label className="text-[10px] font-black text-orange-400 uppercase">評分</label><select value={newLog.rating || 5} onChange={e => setNewLog(p => ({...p, rating: parseInt(e.target.value)}))} className="w-full px-3 py-2 bg-white rounded-xl border border-orange-100 outline-none text-sm font-bold"><option value="5">⭐⭐⭐⭐⭐</option><option value="4">⭐⭐⭐⭐</option><option value="3">⭐⭐⭐</option><option value="2">⭐⭐</option><option value="1">⭐</option></select></div>
                        </div>
                        <div className="space-y-1"><label className="text-[10px] font-black text-orange-400 uppercase">實作心得</label><textarea value={newLog.feedback || ''} onChange={e => setNewLog(p => ({...p, feedback: e.target.value}))} className="w-full px-3 py-2 bg-white rounded-xl border border-orange-100 outline-none text-sm min-h-[80px]" placeholder="今日口感如何？" /></div>
                        
                        {/* 實作紀錄照片上傳 */}
                        <div className="space-y-2">
                          <label className="text-[10px] font-black text-orange-400 uppercase">上傳成品照 (可選)</label>
                          <div className="space-y-3">
                            <button 
                              type="button"
                              onClick={() => logPhotoInputRef.current?.click()} 
                              className="w-full py-3 bg-white border border-orange-100 rounded-xl text-xs font-bold text-orange-600 hover:bg-orange-50 transition-all active:scale-95 flex items-center justify-center gap-2"
                            >
                              {newLog.photoUrl ? '🔄 更換照片' : '📷 選擇照片'}
                            </button>
                            
                            {newLog.photoUrl && (
                              <div className="aspect-video w-full bg-orange-50/30 rounded-2xl border border-orange-100 flex items-center justify-center overflow-hidden relative group shadow-sm">
                                <img src={newLog.photoUrl} className="w-full h-full object-cover" alt="預覽" />
                                <button 
                                  type="button"
                                  onClick={() => setNewLog(p => ({ ...p, photoUrl: '' }))}
                                  className="absolute top-3 right-3 w-8 h-8 bg-black/40 backdrop-blur-md text-white rounded-full flex items-center justify-center text-sm hover:bg-red-500 transition-all opacity-0 group-hover:opacity-100 shadow-lg"
                                  title="移除照片"
                                >
                                  ✕
                                </button>
                              </div>
                            )}
                          </div>
                          <input type="file" ref={logPhotoInputRef} onChange={handleLogPhotoUpload} className="hidden" accept="image/*" />
                        </div>

                        <button onClick={handleAddLog} className="w-full py-3 bg-[#E67E22] text-white rounded-2xl font-black text-sm shadow-md hover:bg-orange-600 transition-all">儲存這筆紀錄</button>
                      </div>
                    )}
                    <div className="space-y-4">
                      {selectedRecipe.executionLogs && selectedRecipe.executionLogs.length > 0 ? (
                        selectedRecipe.executionLogs.slice(0, 50).map((log, idx) => (
                          <div key={log.id} className={`p-5 bg-slate-50/50 rounded-2xl border border-slate-100 flex gap-4 transition-all hover:bg-white print:bg-white print:border-slate-100 print:p-3 ${idx >= 3 ? 'print:hidden' : ''}`}>
                            <div className="flex-shrink-0 flex flex-col items-center gap-1"><div className="w-12 h-12 bg-orange-100 rounded-full flex items-center justify-center text-orange-500 text-xl print:w-8 print:h-8 print:text-sm">👨‍🍳</div><span className="text-[10px] font-black text-slate-400 whitespace-nowrap">{log.date}</span></div>
                            <div className="flex-grow space-y-1"><div className="flex justify-between items-start"><div className="text-orange-400 text-xs">{'⭐'.repeat(log.rating)}</div>{log.photoUrl && (<a href={log.photoUrl} target="_blank" rel="noreferrer" className="shrink-0 w-10 h-10 rounded-lg overflow-hidden border border-orange-100 block print:hidden"><img src={log.photoUrl} className="w-full h-full object-cover" alt="作品" /></a>)}</div><p className="text-sm text-slate-600 font-bold leading-relaxed print:text-xs">{log.feedback}</p></div>
                          </div>
                        ))
                      ) : (<div className="py-10 text-center text-slate-300 font-bold border-2 border-dashed border-slate-50 rounded-3xl print:hidden">尚未有實作紀錄。</div>)}
                      {selectedRecipe.executionLogs && selectedRecipe.executionLogs.length > 3 && (<p className="hidden print:block text-[10px] text-slate-400 italic text-center">僅顯示最近三筆紀錄...</p>)}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-4 relative z-[100] no-print">
                    <button onClick={() => { if (blockIfReadOnly()) return; setTagInput(''); setFormRecipe(selectedRecipe); setView(AppView.EDIT); }} className="flex-grow py-5 bg-white border border-orange-100 rounded-[32px] font-black text-orange-600 shadow-sm active:scale-95 transition-all hover:bg-orange-50 text-base">編輯配方</button>
                    <button 
                      onClick={() => {
                        if (!isPremiumUser) {
                          triggerUpgradePrompt(true);
                          return;
                        }
                        printWithTitle(selectedRecipe?.title || '食譜');
                      }} 
                      className={`flex-grow py-5 ${isPremiumUser ? 'bg-orange-500 hover:bg-orange-600' : 'bg-[#E8D5C0] text-[#8B5E3C]'} text-white rounded-[32px] font-black shadow-lg active:scale-95 transition-all text-base flex items-center justify-center gap-2`}
                    >
                      <span>🖨️</span>
                      <span>列印 / 存為 PDF {!isPremiumUser && '(VIP)'}</span>
                    </button>
                    <button onClick={() => triggerConfirm(handleDeleteRecipe, "確認刪除食譜？", "妳確定要移除這份食譜嗎？此操作將會永久刪除所有相關資料。")} className="flex-grow py-5 bg-red-50 text-red-500 rounded-[32px] font-black shadow-sm active:scale-95 transition-all hover:bg-red-100 text-base">刪除配方</button>
                  </div>
                </div>
              </div>
            )}
          </main>
      </div>

      <nav className="fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-orange-50 shadow-[0_-10px_30px_rgb(230,126,34,0.06)] px-4 sm:px-8 py-4 flex justify-around items-center z-[1000] rounded-t-[40px] animate-in slide-in-from-bottom-10 duration-500 print:hidden">
        <button onClick={() => setView(AppView.LIST)} className={`flex flex-col items-center gap-1 transition-all ${view === AppView.LIST ? 'text-[#E67E22] scale-110' : 'text-orange-200 hover:text-orange-400'}`}><span className="text-2xl">🏠</span><span className="text-[10px] font-black">首頁</span></button>
        <button 
          onClick={handleCreateNew} 
          className={`flex flex-col items-center gap-1 transition-all ${view === AppView.CREATE || view === AppView.EDIT || view === AppView.MANAGE_CATEGORIES ? 'text-[#E67E22] scale-110' : 'text-orange-200 hover:text-orange-400'}`}
        >
          <span className="text-2xl">📝</span>
          <span className="text-[10px] font-black">食譜</span>
        </button>
        <button onClick={() => setView(AppView.SCALING)} className={`flex flex-col items-center gap-1 transition-all ${view === AppView.SCALING ? 'text-[#E67E22] scale-110' : 'text-orange-200 hover:text-orange-400'}`}><span className="text-2xl">⚖️</span><span className="text-[10px] font-black">換算</span></button>
        <button onClick={() => setView(AppView.COLLECTION)} className={`flex flex-col items-center gap-1 transition-all ${view === AppView.COLLECTION ? 'text-[#E67E22] scale-110' : 'text-orange-200 hover:text-orange-400'}`}><span className="text-2xl">📥</span><span className="text-[10px] font-black">收集</span></button>
      </nav>

      {isDeleteAccountOpen && (
        <div className="fixed inset-0 z-[5000] flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm print:hidden" onClick={() => !isDeletingAccount && setIsDeleteAccountOpen(false)}>
          <div className="bg-white rounded-[32px] shadow-2xl w-full max-w-md p-6 space-y-4" onClick={e => e.stopPropagation()}>
            <h3 className="text-xl font-black text-red-500">刪除帳號</h3>
            <p className="text-sm font-bold text-slate-600 leading-relaxed">
              刪除後，以下資料會<span className="text-red-500">永久刪除、無法復原</span>：所有食譜與照片、心得筆記、分類、草稿、AI 使用紀錄，以及你的登入帳號。
            </p>
            <ul className="text-xs font-bold text-slate-500 space-y-1.5 bg-slate-50 rounded-2xl p-4 list-disc pl-8">
              <li>想保留食譜的話，請先關掉這個視窗，到首頁按「匯出備份」。</li>
              <li>剩餘的會員天數不會自動退款，如需退款請先來信。</li>
              <li>付款紀錄依法需保存一段時間，不會一併刪除。</li>
            </ul>
            <label className="block text-sm font-black text-slate-700">請輸入「刪除帳號」確認</label>
            <input
              type="text"
              value={deleteConfirmText}
              onChange={e => setDeleteConfirmText(e.target.value)}
              placeholder="刪除帳號"
              className="w-full px-4 py-3 rounded-2xl bg-slate-50 border border-slate-200 outline-none text-base font-bold focus:border-red-300"
            />
            <div className="flex gap-3 pt-2">
              <button
                onClick={() => setIsDeleteAccountOpen(false)}
                disabled={isDeletingAccount}
                className="flex-1 py-3 rounded-2xl bg-slate-100 text-slate-600 font-black text-sm"
              >
                取消
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={deleteConfirmText.trim() !== '刪除帳號' || isDeletingAccount}
                className={`flex-1 py-3 rounded-2xl font-black text-sm text-white ${deleteConfirmText.trim() === '刪除帳號' && !isDeletingAccount ? 'bg-red-500 hover:bg-red-600' : 'bg-red-200 cursor-not-allowed'}`}
              >
                {isDeletingAccount ? '刪除中...' : '永久刪除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {isPageHelpOpen && <PageHelpModal view={view} onClose={() => setIsPageHelpOpen(false)} />}

      {/* Help Modal */}
      {isHelpModalOpen && (
        <div className="fixed inset-0 z-[5000] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-md animate-in fade-in duration-300">
          <motion.div 
            initial={{ scale: 0.9, opacity: 0, y: 20 }}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            className="bg-white rounded-[40px] shadow-2xl w-full max-w-md overflow-hidden ring-1 ring-black/5"
          >
            <div className="bg-gradient-to-r from-orange-500 to-orange-600 px-8 py-6 flex items-center justify-between">
              <h3 className="text-white font-black text-xl flex items-center gap-3">
                <span className="bg-white/20 w-10 h-10 rounded-2xl flex items-center justify-center text-2xl shadow-inner">❓</span> 
                使用教學
              </h3>
              <button 
                onClick={() => setIsHelpModalOpen(false)}
                className="bg-white/20 hover:bg-white/40 text-white w-10 h-10 rounded-2xl flex items-center justify-center transition-all active:scale-90"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-8 space-y-8 max-h-[70vh] overflow-y-auto custom-scrollbar-thin">
              <div className="space-y-6">
                <div className="flex items-start gap-4 group">
                  <div className="w-10 h-10 rounded-2xl bg-orange-50 text-orange-600 flex items-center justify-center font-black shrink-0 border border-orange-100 shadow-sm group-hover:bg-orange-500 group-hover:text-white transition-all">1</div>
                  <div className="pt-0.5">
                    <p className="font-black text-slate-800 text-lg leading-tight mb-1">貼上食譜筆記</p>
                    <p className="text-sm text-slate-500 font-bold leading-relaxed">在首頁輸入框直接貼上文字或網址，按下「AI 解析」。</p>
                  </div>
                </div>
                <div className="flex items-start gap-4 group">
                  <div className="w-10 h-10 rounded-2xl bg-orange-50 text-orange-600 flex items-center justify-center font-black shrink-0 border border-orange-100 shadow-sm group-hover:bg-orange-500 group-hover:text-white transition-all">2</div>
                  <div className="pt-0.5">
                    <p className="font-black text-slate-800 text-lg leading-tight mb-1">AI 自動解析</p>
                    <p className="text-sm text-slate-500 font-bold leading-relaxed">系統會自動辨識材料、比例、步驟與師傅名稱。</p>
                  </div>
                </div>
                <div className="flex items-start gap-4 group">
                  <div className="w-10 h-10 rounded-2xl bg-orange-50 text-orange-600 flex items-center justify-center font-black shrink-0 border border-orange-100 shadow-sm group-hover:bg-orange-500 group-hover:text-white transition-all">3</div>
                  <div className="pt-0.5">
                    <p className="font-black text-slate-800 text-lg leading-tight mb-1">彈性調整換算</p>
                    <p className="text-sm text-slate-500 font-bold leading-relaxed">進入換算頁面調整倍數，所有材料份量會自動聯動換算。</p>
                  </div>
                </div>
              </div>
              <div className="pt-4">
                <button
                  onClick={() => setIsHelpModalOpen(false)}
                  className="w-full py-5 bg-[#E67E22] text-white rounded-[24px] font-black text-lg shadow-xl shadow-orange-200 hover:bg-orange-600 active:scale-95 transition-all transform"
                >
                  開始解析食譜！
                </button>
              </div>
            </div>
          </motion.div>
        </div>
      )}

      {/* Modals */}
      <SubscriptionModal 
        isOpen={isSubscriptionModalOpen} 
        message={subscriptionModalMessage}
        onCheckout={handleCheckout}
        isCheckoutLoading={isCheckoutLoading}
        onClose={() => {
          setIsSubscriptionModalOpen(false);
          setSuppressUpgradeModal(true);
          setSubscriptionModalMessage(undefined);
        }} 
      />
      <AIPreviewModal 
        isOpen={!!aiPreviewData} 
        recipes={aiPreviewData || []} 
        onClose={() => setAiPreviewData(null)}
        onImport={applyParsedRecipe}
        onMerge={handleMergeParsedRecipes}
        onImportAll={handleImportAllParsedRecipes}
      />
      

      <ConfirmDialog 
        isOpen={confirmConfig?.isOpen || false}
        title={confirmConfig?.title || ''}
        message={confirmConfig?.message || ''}
        confirmLabel={confirmConfig?.confirmLabel}
        onConfirm={confirmConfig?.onConfirm || (() => {})}
        onCancel={() => setConfirmConfig(null)}
      />
      <Toast 
        isOpen={toast.show} 
        message={toast.message} 
        onClose={() => setToast(p => ({ ...p, show: false }))} 
      />
    </div>
  );
};

export default App;
