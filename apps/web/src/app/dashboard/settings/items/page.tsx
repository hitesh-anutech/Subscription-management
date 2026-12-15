import { ItemAliasManager } from './_components/item-alias-manager';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Item Mapping & Aliases — Settings' };

export default function ItemsSettingsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Item Mapping &amp; Aliases</h1>
        <p className="text-sm text-slate-500 mt-1 max-w-3xl">
          Zoho Books में कोई item rename या re-create होने पर import में subscription से mismatch (&ldquo;No Sub&rdquo;)
          आता है। यहाँ हर item का <b>Zoho Item ID</b> और उसके पुराने नाम/IDs <b>alias</b> के रूप में रखें —
          फिर import matching तीन levels पर चलती है: <b>Item ID → Item Alias → Item Name</b>, इसलिए नाम बदलने पर भी match टूटता नहीं।
        </p>
      </div>
      <ItemAliasManager />
    </div>
  );
}
