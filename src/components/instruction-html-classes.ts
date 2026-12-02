/**
 * Light-theme typography for the sanitised lodge-instructions HTML, shared by
 * the member reader page (`/lodge-instructions`) and the hut-leader page
 * (`/hut-leader-instructions`). The kiosk has its own dark-theme copy.
 *
 * Each document sits under an h2 section title and the reader nests the
 * author's headings below it (`underSectionTitle`, #5345), so the HTML only
 * ever carries h3 to h6: Heading 1 is the h3, Heading 2 the h4. Each level
 * reads smaller than the one above it and than the section title.
 */
export const INSTRUCTION_HTML_CLASSES =
  "text-base leading-7 text-foreground [&_a]:text-info-11 [&_a]:underline [&_h3]:mt-4 [&_h3]:mb-2 [&_h3]:text-lg [&_h3]:font-bold [&_h4]:mt-4 [&_h4]:mb-2 [&_h4]:text-base [&_h4]:font-semibold [&_h5]:mt-3 [&_h5]:mb-1 [&_h5]:text-base [&_h5]:font-medium [&_h6]:mt-3 [&_h6]:mb-1 [&_h6]:text-sm [&_h6]:font-medium [&_hr]:my-4 [&_li]:my-1 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-2 [&_table]:my-3 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-border [&_td]:p-2 [&_th]:border [&_th]:border-border [&_th]:bg-muted [&_th]:p-2 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6";
