import Image from 'next/image';
import SiteIcon from '@/components/marketing/SiteIcon';

/** A picture of a made-up shop's online store (app/s/[slug]), built from the same classes. Nothing in it can be used. */

const CLOTH = [
  ['cloth-3', 'Garden Gate, 5 yards', '₦14,500'],
  ['cloth-4', 'Marigold, 5 yards', '₦14,500'],
  ['cloth-5', 'Violet Steps, 5 yards', '₦15,200'],
  ['cloth-6', 'Honey Drum, 5 yards', '₦17,800'],
];

export default function SampleStore() {
  return (
    <div role="img" aria-label="A sample online store, Kemi’s Fabrics, with cloth for sale, prices and an Add to cart button on each" className="font-[family-name:var(--font-inter)] text-gray-900">
      <div aria-hidden="true">
        <div className="flex flex-col items-center px-4 pb-8 pt-10 text-center">
          <span className="grid h-20 w-20 place-items-center rounded-full border border-gray-200 bg-gray-50 text-2xl font-medium text-gray-700">KF</span>
          <p className="mt-4 text-3xl font-medium tracking-tight">Kemi’s Fabrics</p>
          <p className="mt-2 text-base text-gray-600">Adire and bright prints, sold in 5-yard pieces.</p>
          <p className="mt-2 text-sm text-gray-600">Abeokuta, Ogun State</p>
          <span className="mt-6 inline-flex min-h-[48px] items-center gap-2 rounded-full bg-whatsapp px-6 text-base font-medium text-gray-950"><SiteIcon name="whatsapp" className="h-5 w-5" />Order on WhatsApp</span>
        </div>
        <div className="flex gap-2 border-b border-gray-200 px-4 py-3 text-sm font-medium">
          <span className="inline-flex min-h-[44px] items-center rounded-full bg-gray-900 px-4 text-white">Prints</span>
          <span className="inline-flex min-h-[44px] items-center rounded-full border border-gray-300 px-4 text-gray-800">Indigo</span>
        </div>
        <p className="px-4 pt-6 text-xl font-medium">Prints</p>
        <div className="grid grid-cols-2 gap-x-4 gap-y-8 px-4 pt-4">
          {CLOTH.map(([file, name, price]) => (
            <div key={file}>
              <Image src={`/marketing/${file}.webp`} alt="" width={560} height={560} sizes="(max-width: 960px) 45vw, 340px" className="aspect-square w-full rounded-[14px] border border-gray-200 object-cover" />
              <p className="mt-3 text-[15px] font-medium leading-snug">{name}</p>
              <p className="mt-0.5 text-[15px] text-gray-600">{price}</p>
              <span className="mt-2 inline-flex min-h-[44px] items-center gap-2 rounded-full bg-purple-600 px-5 text-sm font-medium text-white"><SiteIcon name="cart" className="h-5 w-5" />Add to cart</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
