import { writeFileSync } from 'fs'
import { join } from 'path'
import { renderErrorCatalogMarkdown } from '../backend/errors/render'

const outputPath = join(__dirname, '../docs/errors.md')

writeFileSync(outputPath, renderErrorCatalogMarkdown())
