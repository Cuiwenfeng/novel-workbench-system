import { Project } from './models.js';
import { HttpError } from './utils.js';

// 解析 :pid 并把作品挂到 req.project
export async function loadProject(req, res, next) {
  try {
    const project = await Project.findById(req.params.pid);
    if (!project) throw new HttpError(404, '作品不存在');
    req.project = project;
    next();
  } catch (err) {
    next(err);
  }
}
