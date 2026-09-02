import { Carousel } from "@/components/cells"
import { CategoryCard } from "@/components/organisms"
import { listCategories } from "@/lib/data/categories"

/**
 * Top-level categories, read from the catalogue.
 *
 * This used to be a hardcoded array of five demo categories that drifted from
 * whatever the backend actually held. It now renders the real root categories
 * so the homepage and the navigation can never disagree.
 */
export const HomeCategories = async ({ heading }: { heading: string }) => {
  const { parentCategories } = await listCategories()

  if (!parentCategories?.length) {
    return null
  }

  return (
    <section className="bg-primary py-8 w-full">
      <div className="mb-6">
        <h2 className="heading-lg text-primary uppercase">{heading}</h2>
      </div>
      <Carousel
        items={parentCategories.map((category) => (
          <CategoryCard key={category.id} category={category} />
        ))}
      />
    </section>
  )
}
